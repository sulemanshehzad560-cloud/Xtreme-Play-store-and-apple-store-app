import { and, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { appSettings, bookingAssignments, bookings, staffProfiles, users } from "../../db/schema.js";
import { quote } from "../catalog/catalog.js";
import { SYSTEM_ACTOR, type BookingService } from "./booking.service.js";

type Booking = typeof bookings.$inferSelect;
type Log = { warn: (obj: object, msg?: string) => void; error: (obj: object, msg?: string) => void };
type Audit = (actorId: string | null, action: string, targetType: string, targetId: string | null, details?: Record<string, unknown>) => Promise<void>;

export interface DispatchSettings {
  /** auto: confirmed jobs get a team straight away; manual: the office assigns every job. */
  mode: "auto" | "manual";
  /** Team size when the service doesn't say (deep cleaning, surveys, offices...). */
  defaultTeamSize: number;
  /** Minutes kept free between two jobs for travel. */
  travelBufferMinutes: number;
  /** The job must start within this many minutes of the booked time. */
  graceMinutes: number;
  /** Penalty per team member for a job started after the window (AED). */
  latePenaltyAed: number;
}

const KEY = "dispatch";
// Jobs that still hold their team's time.
const BUSY = ["assigned", "en_route", "arrived", "in_progress"] as const;

/**
 * Automatic dispatch. When a job is confirmed (paid, or confirmed by the office) and the mode is
 * "auto", it gets a team from the active staff who are free at that time, sharing jobs out
 * evenly: whoever has the fewest jobs that day goes first, then the fewest over the coming
 * week, then whoever has waited longest since their last assignment. Jobs no one is free
 * for stay in "Paid · needs team" for the office.
 */
export class AutoAssignService {
  private running = Promise.resolve();

  constructor(
    private readonly db: Database,
    private readonly bookings: BookingService,
    private readonly defaults: { mode: "auto" | "manual" },
    private readonly audit: Audit,
    private readonly log: Log,
  ) {}

  async settings(): Promise<DispatchSettings> {
    const [row] = await this.db.select().from(appSettings).where(eq(appSettings.key, KEY)).limit(1);
    const v = (row?.value ?? {}) as Partial<DispatchSettings>;
    return {
      mode: v.mode === "auto" || v.mode === "manual" ? v.mode : this.defaults.mode,
      defaultTeamSize: Number.isInteger(v.defaultTeamSize) && v.defaultTeamSize! >= 1 ? v.defaultTeamSize! : 2,
      travelBufferMinutes: Number.isInteger(v.travelBufferMinutes) && v.travelBufferMinutes! >= 0 ? v.travelBufferMinutes! : 30,
      graceMinutes: Number.isInteger(v.graceMinutes) && v.graceMinutes! >= 0 ? v.graceMinutes! : 30,
      latePenaltyAed: typeof v.latePenaltyAed === "number" && v.latePenaltyAed >= 0 ? v.latePenaltyAed : 25,
    };
  }

  async update(actorId: string, patch: Partial<DispatchSettings>) {
    const before = await this.settings();
    const next = { ...before, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) } as DispatchSettings;
    await this.db
      .insert(appSettings)
      .values({ key: KEY, value: next as unknown as Record<string, unknown>, updatedBy: actorId })
      .onConflictDoUpdate({ target: appSettings.key, set: { value: next as unknown as Record<string, unknown>, updatedBy: actorId, updatedAt: new Date() } });
    await this.audit(actorId, "dispatch.settings", "settings", KEY, { ...next });
    // Switching to automatic also hands out the jobs already waiting for a team.
    const assigned = next.mode === "auto" && before.mode !== "auto" ? await this.assignWaiting() : [];
    return { ...next, assigned };
  }

  /** Called on every status change: a newly confirmed job gets a team when the mode is auto. */
  async onStatusChange(booking: Booking, from: string) {
    // Moving a job back from "assigned" to "confirmed" is the office taking it over: leave it.
    if (booking.status !== "confirmed" || from === "assigned") return;
    if ((await this.settings()).mode !== "auto") return;
    await this.queue(() => this.assignOne(booking.id).then(() => undefined));
  }

  /** Every upcoming confirmed job without a team, earliest first. */
  async assignWaiting() {
    const waiting = await this.db
      .select({ id: bookings.id })
      .from(bookings)
      .where(and(eq(bookings.status, "confirmed"), gte(bookings.scheduledAt, new Date(Date.now() - 2 * 3600e3))))
      .orderBy(bookings.scheduledAt)
      .limit(200);
    const done: { bookingId: string; staffIds: string[] }[] = [];
    await this.queue(async () => {
      for (const w of waiting) {
        const r = await this.assignOne(w.id);
        if (r) done.push(r);
      }
    });
    return done;
  }

  // One at a time, so two jobs confirmed together don't both pick the same free person.
  private queue(fn: () => Promise<void>) {
    const next = this.running.then(fn, fn);
    this.running = next.catch(() => undefined);
    return next;
  }

  /** Picks and assigns a team for one job; null when no one suitable is free. */
  async assignOne(bookingId: string) {
    const [b] = await this.db.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1);
    if (!b || b.status !== "confirmed") return null;
    const s = await this.settings();
    const q = quote({ serviceKey: b.serviceKey, propertyType: b.propertyType, propertySize: b.propertySize });
    const size = Math.max(1, ("cleaners" in q && q.cleaners) || s.defaultTeamSize);
    const team = await this.pickTeam(b, size, s.travelBufferMinutes);
    if (!team.length) {
      this.log.warn({ bookingId, reference: b.reference }, "auto-assign: no staff free for this job");
      return null;
    }
    try {
      await this.bookings.assign(bookingId, SYSTEM_ACTOR, team, team[0]);
      return { bookingId, staffIds: team };
    } catch (err) {
      // Paid while we looked, or the office got there first: nothing to do.
      this.log.warn({ err, bookingId }, "auto-assign skipped");
      return null;
    }
  }

  private async pickTeam(b: Booking, size: number, bufferMin: number) {
    const staff = await this.db
      .select({ id: staffProfiles.userId })
      .from(staffProfiles)
      .innerJoin(users, eq(users.id, staffProfiles.userId))
      .where(and(eq(staffProfiles.active, true), eq(users.role, "staff"), isNull(users.deletedAt), isNull(users.blockedAt)));
    if (!staff.length) return [];
    const ids = staff.map((x) => x.id);

    const start = b.scheduledAt.getTime();
    const end = start + b.durationMinutes * 60e3;
    const buffer = bufferMin * 60e3;
    // Abu Dhabi day of the job, and the week from it.
    const dayFrom = new Date(Math.floor((start + 4 * 3600e3) / 86_400_000) * 86_400_000 - 4 * 3600e3);
    const dayTo = new Date(dayFrom.getTime() + 86_400_000);
    const weekTo = new Date(dayFrom.getTime() + 7 * 86_400_000);

    const jobs = await this.db
      .select({ staffId: bookingAssignments.staffId, at: bookings.scheduledAt, minutes: bookings.durationMinutes, assignedAt: bookingAssignments.assignedAt })
      .from(bookingAssignments)
      .innerJoin(bookings, eq(bookings.id, bookingAssignments.bookingId))
      .where(
        and(
          inArray(bookingAssignments.staffId, ids),
          inArray(bookings.status, [...BUSY]),
          lt(bookings.scheduledAt, weekTo),
          gte(bookings.scheduledAt, new Date(dayFrom.getTime() - 86_400_000)),
        ),
      );
    const last = await this.db
      .select({ staffId: bookingAssignments.staffId, at: sql<Date | null>`max(${bookingAssignments.assignedAt})` })
      .from(bookingAssignments)
      .where(inArray(bookingAssignments.staffId, ids))
      .groupBy(bookingAssignments.staffId);
    const lastAt = new Map(last.map((r) => [r.staffId, r.at ? new Date(r.at).getTime() : 0]));

    const stats = new Map(ids.map((id) => [id, { clash: false, day: 0, week: 0 }]));
    for (const j of jobs) {
      const st = stats.get(j.staffId)!;
      const js = j.at.getTime();
      const je = js + j.minutes * 60e3;
      if (js < end + buffer && je + buffer > start) st.clash = true;
      if (js >= dayFrom.getTime() && js < dayTo.getTime()) st.day += 1;
      if (js >= dayFrom.getTime()) st.week += 1;
    }
    return ids
      .filter((id) => !stats.get(id)!.clash)
      .sort((a, c) => {
        const x = stats.get(a)!;
        const y = stats.get(c)!;
        return x.day - y.day || x.week - y.week || (lastAt.get(a) ?? 0) - (lastAt.get(c) ?? 0) || a.localeCompare(c);
      })
      .slice(0, size);
  }
}
