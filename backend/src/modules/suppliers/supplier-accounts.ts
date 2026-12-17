import { and, asc, desc, eq, lt } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { bookingAssignments, bookings, staffPenalties, staffProfiles, supplierEntries, supplierRates, suppliers } from "../../db/schema.js";
import { badRequest, conflict, notFound } from "../../lib/errors.js";
import { serviceName } from "../catalog/catalog.js";
import { isUniqueViolation } from "../bookings/booking.service.js";
import type { Period } from "./supplier.service.js";

type Audit = (actorId: string | null, action: string, targetType: string, targetId: string | null, details?: Record<string, unknown>) => Promise<void>;

const OFFSET = 4 * 3600e3; // Abu Dhabi, UTC+4 all year.
/** Midnight at the start of a YYYY-MM-DD day in Abu Dhabi. */
const dayStart = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - OFFSET);
/** The Abu Dhabi calendar day of an instant. */
export const localDay = (t: Date) => new Date(t.getTime() + OFFSET).toISOString().slice(0, 10);
const aed = (minor: number) => Math.round(minor) / 100;

export interface StatementLine {
  date: string;
  type: "job" | "payment" | "adjustment" | "penalty";
  reference: string;
  description: string;
  staffHours: number | null;
  rateAed: number | null;
  /** Work done or an addition: adds to what Xtreme owes the supplier. */
  debitAed: number;
  /** A payment or a deduction: takes off what Xtreme owes. */
  creditAed: number;
  balanceAed: number;
}

export interface Statement {
  supplier: { id: string; name: string; contactName: string | null; contactPhone: string | null; email: string | null; active: boolean };
  period: { from: string; to: string };
  currency: "AED";
  currentRateAed: number | null;
  openingBalanceAed: number;
  totals: { jobs: number; staffHours: number; workAed: number; paymentsAed: number; adjustmentsAed: number; penaltiesAed: number; closingBalanceAed: number };
  /** Completed jobs in the period with no rate in force on their day; they count as 0. */
  jobsWithoutRate: number;
  lines: StatementLine[];
}

/**
 * Supplier money: the hourly rate Xtreme pays each supplier (with history), the payments and
 * adjustments recorded against them, and the statement of account built from those and the
 * completed jobs their staff worked. The balance is what Xtreme owes the supplier.
 */
export class SupplierAccountService {
  constructor(
    private readonly db: Database,
    private readonly audit: Audit,
  ) {}

  private async supplier(id: string) {
    const [row] = await this.db.select().from(suppliers).where(eq(suppliers.id, id)).limit(1);
    if (!row) throw notFound("Supplier");
    return row;
  }

  // ------------------------------------------------------------ rates and entries (admin)

  async account(supplierId: string) {
    await this.supplier(supplierId);
    const rates = await this.db.select().from(supplierRates).where(eq(supplierRates.supplierId, supplierId)).orderBy(desc(supplierRates.effectiveFrom));
    const entries = await this.db
      .select()
      .from(supplierEntries)
      .where(eq(supplierEntries.supplierId, supplierId))
      .orderBy(desc(supplierEntries.entryDate), desc(supplierEntries.createdAt))
      .limit(300);
    return {
      rates: rates.map((r) => ({ id: r.id, hourlyRateAed: aed(r.hourlyRateMinor), effectiveFrom: r.effectiveFrom })),
      entries: entries.map((e) => ({ id: e.id, kind: e.kind, amountAed: aed(e.amountMinor), entryDate: e.entryDate, reference: e.reference, note: e.note, createdAt: e.createdAt.toISOString() })),
    };
  }

  async setRate(actorId: string, supplierId: string, input: { hourlyRateAed: number; effectiveFrom: string }) {
    const s = await this.supplier(supplierId);
    const hourlyRateMinor = Math.round(input.hourlyRateAed * 100);
    const [row] = await this.db
      .insert(supplierRates)
      .values({ supplierId, hourlyRateMinor, effectiveFrom: input.effectiveFrom, createdBy: actorId })
      .onConflictDoUpdate({ target: [supplierRates.supplierId, supplierRates.effectiveFrom], set: { hourlyRateMinor, createdBy: actorId, createdAt: new Date() } })
      .returning();
    await this.audit(actorId, "supplier.rate_set", "supplier", supplierId, { supplier: s.name, hourlyRateAed: input.hourlyRateAed, effectiveFrom: input.effectiveFrom });
    return { id: row!.id, hourlyRateAed: aed(row!.hourlyRateMinor), effectiveFrom: row!.effectiveFrom };
  }

  async deleteRate(actorId: string, supplierId: string, rateId: string) {
    const [row] = await this.db.delete(supplierRates).where(and(eq(supplierRates.id, rateId), eq(supplierRates.supplierId, supplierId))).returning();
    if (!row) throw notFound("Rate");
    await this.audit(actorId, "supplier.rate_deleted", "supplier", supplierId, { hourlyRateAed: aed(row.hourlyRateMinor), effectiveFrom: row.effectiveFrom });
  }

  async addEntry(
    actorId: string,
    supplierId: string,
    input: { kind: "payment" | "adjustment"; amountAed: number; entryDate: string; reference?: string | null | undefined; note?: string | null | undefined },
  ) {
    const s = await this.supplier(supplierId);
    const amountMinor = Math.round(input.amountAed * 100);
    if (input.kind === "payment" && amountMinor <= 0) throw badRequest("bad_amount", "A payment must be more than zero");
    if (input.kind === "adjustment" && amountMinor === 0) throw badRequest("bad_amount", "An adjustment can't be zero");
    try {
      const [row] = await this.db
        .insert(supplierEntries)
        .values({ supplierId, kind: input.kind, amountMinor, entryDate: input.entryDate, reference: input.reference || null, note: input.note || null, createdBy: actorId })
        .returning();
      await this.audit(actorId, `supplier.${input.kind}_recorded`, "supplier", supplierId, { supplier: s.name, amountAed: aed(amountMinor), date: input.entryDate, reference: input.reference ?? null });
      return { id: row!.id, kind: row!.kind, amountAed: aed(row!.amountMinor), entryDate: row!.entryDate, reference: row!.reference, note: row!.note };
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict("duplicate", "This entry already exists");
      throw err;
    }
  }

  async deleteEntry(actorId: string, supplierId: string, entryId: string) {
    const [row] = await this.db.delete(supplierEntries).where(and(eq(supplierEntries.id, entryId), eq(supplierEntries.supplierId, supplierId))).returning();
    if (!row) throw notFound("Entry");
    await this.audit(actorId, "supplier.entry_deleted", "supplier", supplierId, { kind: row.kind, amountAed: aed(row.amountMinor), date: row.entryDate, reference: row.reference });
  }

  // ------------------------------------------------------------ statement of account

  /** One supplier's statement for the period, with the balance brought forward. */
  async statement(supplierId: string, period: Period): Promise<Statement> {
    const s = await this.supplier(supplierId);
    const rates = await this.db.select().from(supplierRates).where(eq(supplierRates.supplierId, supplierId)).orderBy(asc(supplierRates.effectiveFrom));
    const rateOn = (day: string) => {
      let found: number | null = null;
      for (const r of rates) if (r.effectiveFrom <= day) found = r.hourlyRateMinor;
      return found;
    };

    // Every completed job the supplier's staff worked up to the end of the period (earlier ones
    // make up the balance brought forward). Only this supplier's staff on the job are counted.
    const rows = await this.db
      .select({
        id: bookings.id,
        reference: bookings.reference,
        serviceKey: bookings.serviceKey,
        completedAt: bookings.completedAt,
        minutes: bookings.durationMinutes,
        staffName: staffProfiles.displayName,
      })
      .from(bookingAssignments)
      .innerJoin(bookings, eq(bookings.id, bookingAssignments.bookingId))
      .innerJoin(staffProfiles, eq(staffProfiles.userId, bookingAssignments.staffId))
      .where(and(eq(staffProfiles.supplierId, supplierId), eq(bookings.status, "completed"), lt(bookings.completedAt, period.to)));
    const jobs = new Map<string, { reference: string; serviceKey: string; at: Date; minutes: number; staff: string[] }>();
    for (const r of rows) {
      if (!r.completedAt) continue;
      const j = jobs.get(r.id) ?? { reference: r.reference, serviceKey: r.serviceKey, at: r.completedAt, minutes: r.minutes, staff: [] };
      j.staff.push(r.staffName);
      jobs.set(r.id, j);
    }

    const entries = await this.db
      .select()
      .from(supplierEntries)
      .where(eq(supplierEntries.supplierId, supplierId))
      .orderBy(asc(supplierEntries.entryDate), asc(supplierEntries.createdAt));

    type Item = { at: Date; line: Omit<StatementLine, "balanceAed">; debit: number; credit: number; noRate?: boolean; adjustment?: number };
    const items: Item[] = [];
    for (const j of jobs.values()) {
      const day = localDay(j.at);
      const rate = rateOn(day);
      const staffMinutes = j.minutes * j.staff.length;
      const debit = rate == null ? 0 : Math.round((rate * staffMinutes) / 60);
      items.push({
        at: j.at,
        debit,
        credit: 0,
        noRate: rate == null,
        line: {
          date: j.at.toISOString(),
          type: "job",
          reference: j.reference,
          description: `${serviceName(j.serviceKey)} · ${j.staff.sort().join(", ")}`,
          staffHours: Math.round((staffMinutes / 60) * 100) / 100,
          rateAed: rate == null ? null : aed(rate),
          debitAed: aed(debit),
          creditAed: 0,
        },
      });
    }
    for (const e of entries) {
      const at = dayStart(e.entryDate);
      if (at >= period.to) continue;
      const debit = e.kind === "adjustment" && e.amountMinor > 0 ? e.amountMinor : 0;
      const credit = e.kind === "payment" ? e.amountMinor : e.amountMinor < 0 ? -e.amountMinor : 0;
      const label = e.kind === "payment" ? "Payment to supplier" : e.amountMinor > 0 ? "Adjustment (added)" : "Adjustment (deducted)";
      items.push({
        at,
        debit,
        credit,
        ...(e.kind === "adjustment" ? { adjustment: e.amountMinor } : {}),
        line: {
          date: at.toISOString(),
          type: e.kind,
          reference: e.reference ?? "",
          description: e.note ? `${label} · ${e.note}` : label,
          staffHours: null,
          rateAed: null,
          debitAed: aed(debit),
          creditAed: aed(credit),
        },
      });
    }
    // Lateness penalties on the supplier's staff (applied by the office) come off what's owed.
    const penalties = await this.db
      .select({ p: staffPenalties, reference: bookings.reference, staffName: staffProfiles.displayName })
      .from(staffPenalties)
      .innerJoin(staffProfiles, eq(staffProfiles.userId, staffPenalties.staffId))
      .innerJoin(bookings, eq(bookings.id, staffPenalties.bookingId))
      .where(and(eq(staffProfiles.supplierId, supplierId), eq(staffPenalties.status, "applied"), lt(staffPenalties.createdAt, period.to)));
    for (const { p, reference, staffName } of penalties) {
      if (p.amountMinor <= 0) continue;
      items.push({
        at: p.createdAt,
        debit: 0,
        credit: p.amountMinor,
        line: {
          date: p.createdAt.toISOString(),
          type: "penalty",
          reference,
          description: `Late start penalty · ${staffName} (${p.minutesLate} min late)`,
          staffHours: null,
          rateAed: null,
          debitAed: 0,
          creditAed: aed(p.amountMinor),
        },
      });
    }
    items.sort((a, b) => a.at.getTime() - b.at.getTime());

    let opening = 0;
    let balance = 0;
    const lines: StatementLine[] = [];
    const totals = { jobs: 0, staffMinutes: 0, work: 0, payments: 0, adjustments: 0, penalties: 0 };
    let jobsWithoutRate = 0;
    for (const it of items) {
      if (it.at < period.from) {
        opening += it.debit - it.credit;
        continue;
      }
      if (lines.length === 0) balance = opening;
      balance += it.debit - it.credit;
      lines.push({ ...it.line, balanceAed: aed(balance) });
      if (it.line.type === "job") {
        totals.jobs += 1;
        totals.staffMinutes += Math.round((it.line.staffHours ?? 0) * 60);
        totals.work += it.debit;
        if (it.noRate) jobsWithoutRate += 1;
      } else if (it.line.type === "payment") totals.payments += it.credit;
      else if (it.line.type === "penalty") totals.penalties += it.credit;
      else totals.adjustments += it.adjustment ?? 0;
    }
    const closing = opening + totals.work - totals.payments + totals.adjustments - totals.penalties;
    return {
      supplier: { id: s.id, name: s.name, contactName: s.contactName, contactPhone: s.contactPhone, email: s.email, active: s.active },
      period: { from: period.from.toISOString(), to: period.to.toISOString() },
      currency: "AED",
      currentRateAed: (() => {
        const r = rateOn(localDay(new Date()));
        return r == null ? null : aed(r);
      })(),
      openingBalanceAed: aed(opening),
      totals: {
        jobs: totals.jobs,
        staffHours: Math.round((totals.staffMinutes / 60) * 100) / 100,
        workAed: aed(totals.work),
        paymentsAed: aed(totals.payments),
        adjustmentsAed: aed(totals.adjustments),
        penaltiesAed: aed(totals.penalties),
        closingBalanceAed: aed(closing),
      },
      jobsWithoutRate,
      lines,
    };
  }

  /** Every supplier's statement for the period, and the totals across them (admin only). */
  async statementAll(period: Period) {
    const list = await this.db.select({ id: suppliers.id }).from(suppliers).orderBy(suppliers.name);
    const statements: Statement[] = [];
    for (const { id } of list) statements.push(await this.statement(id, period));
    const sum = (f: (s: Statement) => number) => Math.round(statements.reduce((a, s) => a + f(s) * 100, 0)) / 100;
    return {
      period: { from: period.from.toISOString(), to: period.to.toISOString() },
      currency: "AED" as const,
      totals: {
        suppliers: statements.length,
        jobs: statements.reduce((a, s) => a + s.totals.jobs, 0),
        staffHours: sum((s) => s.totals.staffHours),
        openingBalanceAed: sum((s) => s.openingBalanceAed),
        workAed: sum((s) => s.totals.workAed),
        paymentsAed: sum((s) => s.totals.paymentsAed),
        adjustmentsAed: sum((s) => s.totals.adjustmentsAed),
        penaltiesAed: sum((s) => s.totals.penaltiesAed),
        closingBalanceAed: sum((s) => s.totals.closingBalanceAed),
      },
      statements,
    };
  }
}

