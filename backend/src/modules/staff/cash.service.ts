import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { bookingAssignments, bookings, cashHandovers, payments, staffProfiles, users } from "../../db/schema.js";
import { badRequest, notFound } from "../../lib/errors.js";
import { serviceName } from "../catalog/catalog.js";
import type { NotificationService } from "../notifications/notification.service.js";

type Audit = (actorId: string | null, action: string, targetType: string, targetId: string | null, details?: Record<string, unknown>) => Promise<void>;
const aed = (minor: number) => Math.round(minor) / 100;

/** Start of the current month in Abu Dhabi time (UTC+4). */
function monthStart(now = new Date()) {
  const local = new Date(now.getTime() + 4 * 3600e3);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - 4 * 3600e3);
}

/**
 * Cash customers pay to staff on the day. Every cash payment a staff member confirms in the
 * app is money they hold for Xtreme until they hand it to the office, which records the
 * handover here. What a staff member holds = cash collected − cash handed over.
 */
export class CashService {
  constructor(
    private readonly db: Database,
    private readonly notifications: NotificationService,
    private readonly audit: Audit,
  ) {}

  private async totals(staffIds?: string[]) {
    const collected = await this.db
      .select({ staffId: payments.collectedBy, minor: sql<number>`coalesce(sum(${payments.amountMinor}), 0)::int`, last: sql<Date | null>`max(${payments.capturedAt})` })
      .from(payments)
      .where(and(eq(payments.kind, "cash"), isNotNull(payments.collectedBy), staffIds ? inArray(payments.collectedBy, staffIds) : undefined))
      .groupBy(payments.collectedBy);
    const handed = await this.db
      .select({ staffId: cashHandovers.staffId, minor: sql<number>`coalesce(sum(${cashHandovers.amountMinor}), 0)::int`, last: sql<Date | null>`max(${cashHandovers.receivedAt})` })
      .from(cashHandovers)
      .where(staffIds ? inArray(cashHandovers.staffId, staffIds) : undefined)
      .groupBy(cashHandovers.staffId);
    const map = new Map<string, { collectedMinor: number; handedMinor: number; lastCollectedAt: Date | null; lastHandoverAt: Date | null }>();
    const get = (id: string) => map.get(id) ?? map.set(id, { collectedMinor: 0, handedMinor: 0, lastCollectedAt: null, lastHandoverAt: null }).get(id)!;
    for (const r of collected) Object.assign(get(r.staffId!), { collectedMinor: r.minor, lastCollectedAt: r.last ? new Date(r.last) : null });
    for (const r of handed) Object.assign(get(r.staffId), { handedMinor: r.minor, lastHandoverAt: r.last ? new Date(r.last) : null });
    return map;
  }

  /** Every staff member who has collected cash or handed any over, most owed first. */
  async balances() {
    const totals = await this.totals();
    if (!totals.size) return { totalHeldAed: 0, staff: [] };
    const people = await this.db
      .select({ id: staffProfiles.userId, name: staffProfiles.displayName, code: staffProfiles.employeeCode, supplier: staffProfiles.supplierCompany, phone: users.phone })
      .from(staffProfiles)
      .innerJoin(users, eq(users.id, staffProfiles.userId))
      .where(inArray(staffProfiles.userId, [...totals.keys()]));
    const staff = people
      .map((p) => {
        const t = totals.get(p.id)!;
        return {
          staffId: p.id,
          name: p.name,
          employeeCode: p.code,
          supplierCompany: p.supplier,
          phone: p.phone,
          collectedAed: aed(t.collectedMinor),
          handedOverAed: aed(t.handedMinor),
          heldAed: aed(t.collectedMinor - t.handedMinor),
          lastCollectedAt: t.lastCollectedAt?.toISOString() ?? null,
          lastHandoverAt: t.lastHandoverAt?.toISOString() ?? null,
        };
      })
      .sort((a, b) => b.heldAed - a.heldAed || a.name.localeCompare(b.name));
    return { totalHeldAed: aed(staff.reduce((n, s) => n + Math.round(s.heldAed * 100), 0)), staff };
  }

  /** One staff member's cash account: what they collected, what they handed over, what they hold. */
  async account(staffId: string, limit = 200) {
    const [person] = await this.db
      .select({ name: staffProfiles.displayName, code: staffProfiles.employeeCode })
      .from(staffProfiles)
      .where(eq(staffProfiles.userId, staffId));
    if (!person) throw notFound("Staff member");
    const t = (await this.totals([staffId])).get(staffId) ?? { collectedMinor: 0, handedMinor: 0 };

    const collected = await this.db
      .select({ p: payments, reference: bookings.reference, serviceKey: bookings.serviceKey, scheduledAt: bookings.scheduledAt, address: bookings.address })
      .from(payments)
      .innerJoin(bookings, eq(bookings.id, payments.bookingId))
      .where(and(eq(payments.kind, "cash"), eq(payments.collectedBy, staffId)))
      .orderBy(desc(payments.capturedAt))
      .limit(limit);
    const handed = await this.db
      .select({ h: cashHandovers, receivedByName: users.fullName })
      .from(cashHandovers)
      .leftJoin(users, eq(users.id, cashHandovers.receivedBy))
      .where(eq(cashHandovers.staffId, staffId))
      .orderBy(desc(cashHandovers.receivedAt))
      .limit(limit);

    const entries = [
      ...collected.map((r) => ({
        type: "collected" as const,
        id: r.p.id,
        at: (r.p.capturedAt ?? r.p.createdAt).toISOString(),
        amountAed: aed(r.p.amountMinor),
        bookingId: r.p.bookingId,
        reference: r.reference,
        service: serviceName(r.serviceKey),
        area: r.address.area ?? null,
        jobDate: r.scheduledAt.toISOString(),
      })),
      ...handed.map((r) => ({
        type: "handover" as const,
        id: r.h.id,
        at: r.h.receivedAt.toISOString(),
        amountAed: aed(r.h.amountMinor),
        note: r.h.note,
        receivedBy: r.receivedByName ?? "Xtreme office",
      })),
    ].sort((a, b) => b.at.localeCompare(a.at));

    const since = monthStart();
    const [jobs] = await this.db
      .select({
        total: sql<number>`count(*)::int`,
        month: sql<number>`count(*) filter (where ${bookings.scheduledAt} >= ${since})::int`,
        monthMinutes: sql<number>`coalesce(sum(${bookings.durationMinutes}) filter (where ${bookings.scheduledAt} >= ${since}), 0)::int`,
      })
      .from(bookingAssignments)
      .innerJoin(bookings, eq(bookings.id, bookingAssignments.bookingId))
      .where(and(eq(bookingAssignments.staffId, staffId), eq(bookings.status, "completed")));

    return {
      staffId,
      name: person.name,
      employeeCode: person.code,
      collectedAed: aed(t.collectedMinor),
      handedOverAed: aed(t.handedMinor),
      heldAed: aed(t.collectedMinor - t.handedMinor),
      jobs: { completed: jobs?.total ?? 0, completedThisMonth: jobs?.month ?? 0, hoursThisMonth: Math.round(((jobs?.monthMinutes ?? 0) / 60) * 10) / 10 },
      entries,
    };
  }

  /** The office records cash a staff member handed over. It can't be more than they hold. */
  async recordHandover(adminId: string, staffId: string, input: { amountMinor: number; note?: string | null | undefined; receivedAt?: Date | undefined }) {
    const t = (await this.totals([staffId])).get(staffId) ?? { collectedMinor: 0, handedMinor: 0 };
    const held = t.collectedMinor - t.handedMinor;
    if (input.amountMinor <= 0) throw badRequest("invalid_amount", "Enter the amount received");
    if (input.amountMinor > held) throw badRequest("more_than_held", `This staff member holds AED ${aed(held)} in cash`);
    const [row] = await this.db
      .insert(cashHandovers)
      .values({ staffId, amountMinor: input.amountMinor, note: input.note?.trim() || null, receivedBy: adminId, ...(input.receivedAt ? { receivedAt: input.receivedAt } : {}) })
      .returning();
    await this.audit(adminId, "cash.handover", "staff", staffId, { handoverId: row!.id, amountAed: aed(input.amountMinor), note: row!.note });
    const left = aed(held - input.amountMinor);
    void this.notifications.notify([staffId], {
      title: `Cash received: AED ${aed(input.amountMinor)}`,
      body: left > 0 ? `The office received your cash. You still hold AED ${left} for Xtreme.` : "The office received your cash. You hold no cash for Xtreme now.",
      data: { type: "cash" },
    });
    return this.account(staffId);
  }

  /** Removes a handover recorded by mistake. */
  async removeHandover(adminId: string, id: string) {
    const [row] = await this.db.delete(cashHandovers).where(eq(cashHandovers.id, id)).returning();
    if (!row) throw notFound("Handover");
    await this.audit(adminId, "cash.handover_removed", "staff", row.staffId, { handoverId: id, amountAed: aed(row.amountMinor) });
    return this.account(row.staffId);
  }
}
