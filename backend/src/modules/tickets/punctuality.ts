import { and, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { bookingAssignments, bookingEvents, bookings, staffPenalties, staffProfiles, supportTickets } from "../../db/schema.js";
import { notFound } from "../../lib/errors.js";
import type { NotificationService } from "../notifications/notification.service.js";
import type { DispatchSettings } from "../bookings/auto-assign.js";

type Booking = typeof bookings.$inferSelect;
type Log = { warn: (obj: object, msg?: string) => void };
type Audit = (actorId: string | null, action: string, targetType: string, targetId: string | null, details?: Record<string, unknown>) => Promise<void>;

/** Issues on the customer's side: reporting one puts a lateness penalty on hold for support. */
export const CUSTOMER_SIDE = ["customer_not_home", "no_access", "customer_delayed", "extra_work_requested", "payment_issue", "safety_concern"] as const;
const WAITING = ["assigned", "en_route", "arrived"] as const;
const aed = (minor: number) => Math.round(minor) / 100;

/**
 * The start window. A job booked for 8:00 must start (the team taps "Start the job") by
 * 8:00 + grace minutes (30 by default). Started later, every team member gets a lateness
 * penalty, unless the team reported a customer-side issue on the job, which puts it on hold
 * for the support team to decide. Supplier staff penalties come off the supplier's statement.
 */
export class PunctualityService {
  constructor(
    private readonly db: Database,
    private readonly settings: () => Promise<DispatchSettings>,
    private readonly notifications: NotificationService,
    private readonly audit: Audit,
    private readonly log: Log,
  ) {}

  startBy(scheduledAt: Date, graceMinutes: number) {
    return new Date(scheduledAt.getTime() + graceMinutes * 60e3);
  }

  async window(scheduledAt: Date) {
    const s = await this.settings();
    return { graceMinutes: s.graceMinutes, startBy: this.startBy(scheduledAt, s.graceMinutes).toISOString(), latePenaltyAed: s.latePenaltyAed };
  }

  /** On "in_progress": records a penalty for each team member when the job started late. */
  async onStatusChange(booking: Booking) {
    if (booking.status !== "in_progress") return;
    const s = await this.settings();
    const startedAt = booking.updatedAt;
    const deadline = this.startBy(booking.scheduledAt, s.graceMinutes);
    if (startedAt <= deadline) return;
    const minutesLate = Math.ceil((startedAt.getTime() - deadline.getTime()) / 60e3);
    const team = await this.db.select({ id: bookingAssignments.staffId }).from(bookingAssignments).where(eq(bookingAssignments.bookingId, booking.id));
    if (!team.length) return;
    const held = await this.hasCustomerIssue(booking.id);
    const amountMinor = Math.round(s.latePenaltyAed * 100);
    await this.db
      .insert(staffPenalties)
      .values(team.map((m) => ({ bookingId: booking.id, staffId: m.id, minutesLate, amountMinor, status: held ? ("under_review" as const) : ("applied" as const) })))
      .onConflictDoNothing();
    void this.notifications.notify(
      team.map((m) => m.id),
      {
        title: `Job ${booking.reference} started ${minutesLate} min late`,
        body: held
          ? "You reported a customer issue on this job, so support will review the lateness penalty."
          : `It had to start by ${clock(deadline)}. A lateness penalty of AED ${s.latePenaltyAed} applies. Report an issue on the job if the delay was on the customer's side.`,
        data: { type: "penalty", bookingId: booking.id },
      },
    );
  }

  private async hasCustomerIssue(bookingId: string) {
    const [row] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(supportTickets)
      .where(and(eq(supportTickets.bookingId, bookingId), inArray(supportTickets.category, [...CUSTOMER_SIDE])));
    return (row?.n ?? 0) > 0;
  }

  /** A customer-side issue reported on a job puts its lateness penalties on hold for support. */
  async holdForReview(bookingId: string) {
    await this.db
      .update(staffPenalties)
      .set({ status: "under_review" })
      .where(and(eq(staffPenalties.bookingId, bookingId), eq(staffPenalties.status, "applied"), sql`${staffPenalties.decidedBy} is null`));
  }

  /**
   * Run every minute: jobs whose start window has passed without starting. The office and the
   * team are told once per job.
   */
  async alertOverdue(now = new Date()) {
    const s = await this.settings();
    const cutoff = new Date(now.getTime() - s.graceMinutes * 60e3);
    const overdue = await this.db
      .select()
      .from(bookings)
      .where(and(inArray(bookings.status, [...WAITING]), lt(bookings.scheduledAt, cutoff), gte(bookings.scheduledAt, new Date(cutoff.getTime() - 6 * 3600e3))))
      .limit(100);
    let alerted = 0;
    for (const b of overdue) {
      const [done] = await this.db.select({ id: bookingEvents.id }).from(bookingEvents).where(and(eq(bookingEvents.bookingId, b.id), eq(bookingEvents.type, "start_overdue"))).limit(1);
      if (done) continue;
      await this.db.insert(bookingEvents).values({ bookingId: b.id, type: "start_overdue", data: { startBy: this.startBy(b.scheduledAt, s.graceMinutes).toISOString() } });
      const team = await this.db.select({ id: bookingAssignments.staffId }).from(bookingAssignments).where(eq(bookingAssignments.bookingId, b.id));
      const startBy = clock(this.startBy(b.scheduledAt, s.graceMinutes));
      void this.notifications.notifyAdmins({ title: `${b.reference} hasn't started`, body: `It had to start by ${startBy}. The team is ${label(b.status)}.`, data: { type: "booking", bookingId: b.id } });
      void this.notifications.notify(
        team.map((m) => m.id),
        { title: `Start ${b.reference} now`, body: `It had to start by ${startBy}: a lateness penalty applies. If the customer is the reason, report an issue on the job.`, data: { type: "job", bookingId: b.id } },
      );
      alerted += 1;
    }
    if (alerted) this.log.warn({ alerted }, "jobs past their start window");
    return alerted;
  }

  // ------------------------------------------------------------ office

  async list(filter: { status?: "applied" | "under_review" | "waived" | undefined; staffId?: string | undefined; limit: number }) {
    const rows = await this.db
      .select({
        p: staffPenalties,
        reference: bookings.reference,
        scheduledAt: bookings.scheduledAt,
        staffName: staffProfiles.displayName,
        supplier: staffProfiles.supplierCompany,
      })
      .from(staffPenalties)
      .innerJoin(bookings, eq(bookings.id, staffPenalties.bookingId))
      .leftJoin(staffProfiles, eq(staffProfiles.userId, staffPenalties.staffId))
      .where(and(filter.status ? eq(staffPenalties.status, filter.status) : undefined, filter.staffId ? eq(staffPenalties.staffId, filter.staffId) : undefined))
      .orderBy(desc(staffPenalties.createdAt))
      .limit(filter.limit);
    return rows.map((r) => ({ ...penaltyView(r.p), reference: r.reference, scheduledAt: r.scheduledAt.toISOString(), staffName: r.staffName ?? "Staff", supplier: r.supplier ?? null }));
  }

  async forBooking(bookingId: string, staffId?: string) {
    const rows = await this.db
      .select({ p: staffPenalties, staffName: staffProfiles.displayName })
      .from(staffPenalties)
      .leftJoin(staffProfiles, eq(staffProfiles.userId, staffPenalties.staffId))
      .where(and(eq(staffPenalties.bookingId, bookingId), staffId ? eq(staffPenalties.staffId, staffId) : undefined));
    return rows.map((r) => ({ ...penaltyView(r.p), staffName: r.staffName ?? "Staff" }));
  }

  /** Support's decision: apply it, or waive it (e.g. the customer was the reason). */
  async decide(actorId: string, id: string, status: "applied" | "waived", note?: string | null) {
    const [row] = await this.db
      .update(staffPenalties)
      .set({ status, note: note ?? null, decidedBy: actorId, decidedAt: new Date() })
      .where(eq(staffPenalties.id, id))
      .returning();
    if (!row) throw notFound("Penalty");
    await this.audit(actorId, `penalty.${status}`, "booking", row.bookingId, { penaltyId: id, staffId: row.staffId, amountAed: aed(row.amountMinor), note: note ?? null });
    const [b] = await this.db.select({ reference: bookings.reference }).from(bookings).where(eq(bookings.id, row.bookingId));
    void this.notifications.notify([row.staffId], {
      title: status === "waived" ? `Penalty waived · ${b?.reference ?? ""}` : `Penalty confirmed · ${b?.reference ?? ""}`,
      body: status === "waived" ? `The lateness penalty was cancelled.${note ? ` ${note}` : ""}` : `The lateness penalty of AED ${aed(row.amountMinor)} stands.${note ? ` ${note}` : ""}`,
      data: { type: "penalty", bookingId: row.bookingId },
    });
    return penaltyView(row);
  }
}

export function penaltyView(p: typeof staffPenalties.$inferSelect) {
  return {
    id: p.id,
    bookingId: p.bookingId,
    staffId: p.staffId,
    kind: p.kind,
    minutesLate: p.minutesLate,
    amountAed: aed(p.amountMinor),
    status: p.status,
    note: p.note,
    decidedAt: p.decidedAt?.toISOString() ?? null,
    createdAt: p.createdAt.toISOString(),
  };
}

const clock = (d: Date) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Dubai" }).format(d);
const label = (s: string) => ({ assigned: "not on the way yet", en_route: "on the way", arrived: "at the address but hasn't started" })[s] ?? s;
