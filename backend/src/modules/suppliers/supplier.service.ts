import { and, count, desc, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { bookingAssignments, bookings, reviews, staffProfiles, suppliers, users } from "../../db/schema.js";
import { redactContacts } from "../../lib/contact-filter.js";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors.js";
import type { TokenService } from "../auth/tokens.js";
import { serviceName } from "../catalog/catalog.js";
import { isUniqueViolation } from "../bookings/booking.service.js";

type Audit = (actorId: string | null, action: string, targetType: string, targetId: string | null, details?: Record<string, unknown>) => Promise<void>;

export interface SupplierInput {
  name?: string | undefined;
  contactName?: string | null | undefined;
  contactPhone?: string | null | undefined;
  email?: string | null | undefined;
  notes?: string | null | undefined;
  active?: boolean | undefined;
}

export interface Period {
  from: Date;
  to: Date;
}

/**
 * Third-party suppliers: the companies, the logins their managers use, and the read-only
 * view of their own staff and jobs. A supplier only ever sees jobs their own staff worked,
 * and never the customer's name, phone number, exact address or the job's price.
 */
export class SupplierService {
  constructor(
    private readonly db: Database,
    private readonly tokens: TokenService,
    private readonly audit: Audit,
  ) {}

  // ------------------------------------------------------------ companies (admin)

  async list() {
    const rows = await this.db.select().from(suppliers).orderBy(suppliers.name);
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const staff = await this.db
      .select({ supplierId: staffProfiles.supplierId, n: count() })
      .from(staffProfiles)
      .where(and(inArray(staffProfiles.supplierId, ids), eq(staffProfiles.active, true)))
      .groupBy(staffProfiles.supplierId);
    const logins = await this.db
      .select({ supplierId: users.supplierId, n: count() })
      .from(users)
      .where(and(inArray(users.supplierId, ids), eq(users.role, "supplier"), isNull(users.deletedAt)))
      .groupBy(users.supplierId);
    const month = monthToDate();
    const done = await this.db
      .select({ supplierId: staffProfiles.supplierId, n: sql<number>`count(distinct ${bookings.id})::int` })
      .from(bookings)
      .innerJoin(bookingAssignments, eq(bookingAssignments.bookingId, bookings.id))
      .innerJoin(staffProfiles, eq(staffProfiles.userId, bookingAssignments.staffId))
      .where(and(inArray(staffProfiles.supplierId, ids), eq(bookings.status, "completed"), gte(bookings.completedAt, month.from), lt(bookings.completedAt, month.to)))
      .groupBy(staffProfiles.supplierId);
    const by = (list: { supplierId: string | null; n: number }[]) => new Map(list.map((x) => [x.supplierId, x.n]));
    const staffN = by(staff);
    const loginN = by(logins);
    const doneN = by(done);
    return rows.map((s) => ({
      ...supplierView(s),
      activeStaff: staffN.get(s.id) ?? 0,
      logins: loginN.get(s.id) ?? 0,
      completedThisMonth: doneN.get(s.id) ?? 0,
    }));
  }

  async get(id: string) {
    const [row] = await this.db.select().from(suppliers).where(eq(suppliers.id, id)).limit(1);
    if (!row) throw notFound("Supplier");
    return row;
  }

  async create(actorId: string, input: SupplierInput & { name: string }) {
    try {
      const [row] = await this.db.insert(suppliers).values(clean(input) as typeof suppliers.$inferInsert).returning();
      await this.audit(actorId, "supplier.created", "supplier", row!.id, { name: row!.name });
      return supplierView(row!);
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict("supplier_exists", "A supplier with this name already exists");
      throw err;
    }
  }

  async update(actorId: string, id: string, patch: SupplierInput) {
    const before = await this.get(id);
    try {
      const changes = clean(patch);
      const [row] = Object.keys(changes).length
        ? await this.db.update(suppliers).set(changes).where(eq(suppliers.id, id)).returning()
        : [before];
      // Staff records show the company name too: keep it in step with a rename.
      if (patch.name && patch.name !== before.name) {
        await this.db.update(staffProfiles).set({ supplierCompany: patch.name }).where(eq(staffProfiles.supplierId, id));
      }
      // A deactivated supplier's managers lose access straight away.
      if (patch.active === false && before.active) {
        for (const m of await this.managers(id)) await this.tokens.revokeAllForUser(m.id);
      }
      await this.audit(actorId, "supplier.updated", "supplier", id, changes);
      return supplierView(row!);
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict("supplier_exists", "A supplier with this name already exists");
      throw err;
    }
  }

  /** The supplier with this name (any letter case), created if it doesn't exist yet. */
  async findOrCreateByName(name: string) {
    const trimmed = name.trim();
    const [found] = await this.db.select().from(suppliers).where(sql`lower(${suppliers.name}) = lower(${trimmed})`).limit(1);
    if (found) return found;
    const [row] = await this.db.insert(suppliers).values({ name: trimmed }).onConflictDoNothing().returning();
    return row ?? (await this.db.select().from(suppliers).where(sql`lower(${suppliers.name}) = lower(${trimmed})`).limit(1))[0]!;
  }

  // ------------------------------------------------------------ logins (admin)

  async managers(supplierId: string) {
    const rows = await this.db
      .select({ id: users.id, fullName: users.fullName, phone: users.phone, createdAt: users.createdAt, blockedAt: users.blockedAt })
      .from(users)
      .where(and(eq(users.supplierId, supplierId), eq(users.role, "supplier"), isNull(users.deletedAt)))
      .orderBy(users.createdAt);
    return rows.map((r) => ({ id: r.id, fullName: r.fullName, phone: r.phone, blocked: Boolean(r.blockedAt), createdAt: r.createdAt.toISOString() }));
  }

  /** Lets a mobile number sign in to the dashboard as this supplier (with a code sent to it). */
  async addManager(actorId: string, supplierId: string, input: { phone: string; fullName: string }) {
    const supplier = await this.get(supplierId);
    const [existing] = await this.db.select().from(users).where(and(eq(users.phone, input.phone), isNull(users.deletedAt))).limit(1);
    if (existing?.role === "admin") throw conflict("is_admin", "This number already has admin access");
    if (existing?.role === "staff") throw conflict("is_staff", "This number belongs to a staff member. Use a different number for the supplier login.");
    if (existing?.role === "supplier") {
      throw conflict("already_supplier", existing.supplierId === supplierId ? "This number can already sign in for this supplier" : "This number already signs in for another supplier");
    }
    if (existing) {
      const [{ n }] = (await this.db.select({ n: count() }).from(bookings).where(eq(bookings.customerId, existing.id))) as [{ n: number }];
      if (n > 0) throw conflict("is_customer", "This number is a customer account with bookings. Use a different number for the supplier login.");
    }
    const [user] = existing
      ? await this.db
          .update(users)
          .set({ role: "supplier", supplierId, fullName: existing.fullName ?? input.fullName, updatedAt: new Date() })
          .where(eq(users.id, existing.id))
          .returning()
      : await this.db.insert(users).values({ phone: input.phone, fullName: input.fullName, role: "supplier", supplierId }).returning();
    await this.tokens.revokeAllForUser(user!.id);
    await this.audit(actorId, "supplier.login_added", "supplier", supplierId, { phone: input.phone, name: input.fullName, supplier: supplier.name });
    return { id: user!.id, fullName: user!.fullName, phone: user!.phone };
  }

  async removeManager(actorId: string, supplierId: string, userId: string) {
    const [target] = await this.db
      .select()
      .from(users)
      .where(and(eq(users.id, userId), eq(users.role, "supplier"), eq(users.supplierId, supplierId), isNull(users.deletedAt)))
      .limit(1);
    if (!target) throw notFound("Supplier login");
    await this.db.update(users).set({ role: "customer", supplierId: null, updatedAt: new Date() }).where(eq(users.id, userId));
    await this.tokens.revokeAllForUser(userId);
    await this.audit(actorId, "supplier.login_removed", "supplier", supplierId, { phone: target.phone, name: target.fullName });
  }

  // ------------------------------------------------------------ the supplier view

  /**
   * Which supplier a request looks at. A supplier account always sees its own company;
   * an admin chooses one (the "supplier view" in the dashboard).
   */
  async scopeFor(actor: { id: string; role: string }, requested: string | undefined) {
    if (actor.role === "admin") {
      if (!requested) throw badRequest("supplier_required", "Choose which supplier to view");
      return this.get(requested);
    }
    if (actor.role !== "supplier") throw forbidden();
    const [me] = await this.db.select({ supplierId: users.supplierId }).from(users).where(eq(users.id, actor.id)).limit(1);
    if (!me?.supplierId) throw forbidden("This login isn't linked to a supplier. Ask Xtreme to set it up.", "no_supplier");
    // A supplier can't look at another supplier by passing its id.
    if (requested && requested !== me.supplierId) throw notFound("Supplier");
    const supplier = await this.get(me.supplierId);
    if (!supplier.active) throw forbidden("This supplier account is paused. Contact Xtreme.", "supplier_inactive");
    return supplier;
  }

  async overview(supplierId: string, period: Period) {
    const supplier = await this.get(supplierId);
    const staff = await this.db.select().from(staffProfiles).where(eq(staffProfiles.supplierId, supplierId));
    const staffIds = staff.map((s) => s.userId);
    const live = staff.filter((s) => s.active);
    const statusCounts = Object.fromEntries(
      ["available", "en_route", "on_job", "on_break", "off_duty"].map((st) => [st, live.filter((s) => s.status === st).length]),
    );
    if (!staffIds.length) {
      return { supplier: supplierView(supplier), period: periodView(period), staff: { total: 0, active: 0, byStatus: statusCounts }, jobs: emptyJobs() };
    }
    const jobsOf = sql`${bookings.id} in (select ${bookingAssignments.bookingId} from ${bookingAssignments} where ${inArray(bookingAssignments.staffId, staffIds)})`;
    const [done] = await this.db
      .select({ n: count(), minutes: sql<number>`coalesce(sum(${bookings.durationMinutes}), 0)::int` })
      .from(bookings)
      .where(and(jobsOf, eq(bookings.status, "completed"), gte(bookings.completedAt, period.from), lt(bookings.completedAt, period.to)));
    const [rating] = await this.db
      .select({ avg: sql<number | null>`round(avg(${reviews.rating})::numeric, 2)::float`, n: count() })
      .from(reviews)
      .innerJoin(bookings, eq(bookings.id, reviews.bookingId))
      .where(and(jobsOf, eq(bookings.status, "completed"), gte(bookings.completedAt, period.from), lt(bookings.completedAt, period.to)));
    const [active] = await this.db
      .select({ n: count() })
      .from(bookings)
      .where(and(jobsOf, inArray(bookings.status, ["en_route", "arrived", "in_progress"])));
    const [upcoming] = await this.db
      .select({ n: count() })
      .from(bookings)
      .where(and(jobsOf, eq(bookings.status, "assigned"), gte(bookings.scheduledAt, new Date())));
    const [cancelled] = await this.db
      .select({ n: count() })
      .from(bookings)
      .where(and(jobsOf, eq(bookings.status, "cancelled"), gte(bookings.scheduledAt, period.from), lt(bookings.scheduledAt, period.to)));
    return {
      supplier: supplierView(supplier),
      period: periodView(period),
      staff: { total: staff.length, active: live.length, byStatus: statusCounts },
      jobs: {
        completed: done?.n ?? 0,
        hoursWorked: Math.round(((done?.minutes ?? 0) / 60) * 10) / 10,
        averageRating: rating?.avg ?? null,
        ratings: rating?.n ?? 0,
        inProgress: active?.n ?? 0,
        upcoming: upcoming?.n ?? 0,
        cancelled: cancelled?.n ?? 0,
      },
    };
  }

  /** Each of the supplier's staff with their completed jobs, hours and rating in the period. */
  async staff(supplierId: string, period: Period) {
    const staff = await this.db.select().from(staffProfiles).where(eq(staffProfiles.supplierId, supplierId)).orderBy(staffProfiles.displayName);
    if (!staff.length) return [];
    const ids = staff.map((s) => s.userId);
    const stats = await this.db
      .select({
        staffId: bookingAssignments.staffId,
        completed: count(),
        minutes: sql<number>`coalesce(sum(${bookings.durationMinutes}), 0)::int`,
        avgRating: sql<number | null>`round(avg(${reviews.rating})::numeric, 2)::float`,
        ratings: sql<number>`count(${reviews.rating})::int`,
        last: sql<Date | null>`max(${bookings.completedAt})`,
      })
      .from(bookingAssignments)
      .innerJoin(bookings, eq(bookings.id, bookingAssignments.bookingId))
      .leftJoin(reviews, eq(reviews.bookingId, bookings.id))
      .where(and(inArray(bookingAssignments.staffId, ids), eq(bookings.status, "completed"), gte(bookings.completedAt, period.from), lt(bookings.completedAt, period.to)))
      .groupBy(bookingAssignments.staffId);
    const byId = new Map(stats.map((s) => [s.staffId, s]));
    return staff.map((s) => {
      const st = byId.get(s.userId);
      const last = st?.last ? new Date(st.last) : null;
      return {
        id: s.userId,
        displayName: s.displayName,
        employeeCode: s.employeeCode,
        teamName: s.teamName,
        jobTitle: s.jobTitle,
        photoUrl: s.photoUrl,
        status: s.status,
        active: s.active,
        completedJobs: st?.completed ?? 0,
        hoursWorked: Math.round(((st?.minutes ?? 0) / 60) * 10) / 10,
        averageRating: st?.avgRating ?? null,
        ratings: st?.ratings ?? 0,
        lastCompletedAt: last?.toISOString() ?? null,
      };
    });
  }

  /**
   * Jobs the supplier's staff were assigned to, scheduled or completed in the period. Only what the
   * supplier needs to manage their team: no customer name, phone, exact address or price.
   */
  async jobs(supplierId: string, period: Period, opts: { status?: string[] | undefined; staffId?: string | undefined; limit: number; offset: number }) {
    const staff = await this.db
      .select({ id: staffProfiles.userId, name: staffProfiles.displayName })
      .from(staffProfiles)
      .where(eq(staffProfiles.supplierId, supplierId));
    const ids = opts.staffId ? staff.filter((s) => s.id === opts.staffId).map((s) => s.id) : staff.map((s) => s.id);
    if (!ids.length) return { total: 0, jobs: [] };
    const where = and(
      sql`${bookings.id} in (select ${bookingAssignments.bookingId} from ${bookingAssignments} where ${inArray(bookingAssignments.staffId, ids)})`,
      // In the period if it was scheduled or completed in it, so the list matches the totals.
      or(and(gte(bookings.scheduledAt, period.from), lt(bookings.scheduledAt, period.to)), and(gte(bookings.completedAt, period.from), lt(bookings.completedAt, period.to))),
      opts.status?.length ? inArray(bookings.status, opts.status as (typeof bookings.status.enumValues)[number][]) : undefined,
    );
    const [{ n: total }] = (await this.db.select({ n: count() }).from(bookings).where(where)) as [{ n: number }];
    const rows = await this.db.select().from(bookings).where(where).orderBy(desc(bookings.scheduledAt)).limit(opts.limit).offset(opts.offset);
    const bookingIds = rows.map((b) => b.id);
    const team = bookingIds.length
      ? await this.db
          .select({ bookingId: bookingAssignments.bookingId, staffId: bookingAssignments.staffId, isLead: bookingAssignments.isLead })
          .from(bookingAssignments)
          .where(and(inArray(bookingAssignments.bookingId, bookingIds), inArray(bookingAssignments.staffId, staff.map((s) => s.id))))
      : [];
    const names = new Map(staff.map((s) => [s.id, s.name]));
    const revs = bookingIds.length ? await this.db.select().from(reviews).where(inArray(reviews.bookingId, bookingIds)) : [];
    const revMap = new Map(revs.map((r) => [r.bookingId, r]));
    return {
      total,
      jobs: rows.map((b) => {
        const r = revMap.get(b.id);
        return {
          id: b.id,
          reference: b.reference,
          service: serviceName(b.serviceKey),
          serviceKey: b.serviceKey,
          propertyType: b.propertyType,
          propertySize: b.propertySize,
          area: b.address.area,
          status: b.status,
          scheduledAt: b.scheduledAt.toISOString(),
          completedAt: b.completedAt?.toISOString() ?? null,
          durationMinutes: b.durationMinutes,
          team: team.filter((t) => t.bookingId === b.id).map((t) => ({ id: t.staffId, displayName: names.get(t.staffId) ?? "Staff", isLead: t.isLead })),
          rating: r?.rating ?? null,
          // Reviews can mention a phone number or name: keep contact details out.
          comment: r?.comment ? redactContacts(r.comment).text : null,
        };
      }),
    };
  }
}

export function supplierView(s: typeof suppliers.$inferSelect) {
  return {
    id: s.id,
    name: s.name,
    contactName: s.contactName,
    contactPhone: s.contactPhone,
    email: s.email,
    notes: s.notes,
    active: s.active,
    createdAt: s.createdAt.toISOString(),
  };
}

/** The current month so far, in Abu Dhabi time (UTC+4). */
export function monthToDate(now = new Date()): Period {
  const local = new Date(now.getTime() + 4 * 3600e3);
  const from = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - 4 * 3600e3);
  const to = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 1) - 4 * 3600e3);
  return { from, to };
}

const periodView = (p: Period) => ({ from: p.from.toISOString(), to: p.to.toISOString() });
const emptyJobs = () => ({ completed: 0, hoursWorked: 0, averageRating: null, ratings: 0, inProgress: 0, upcoming: 0, cancelled: 0 });
const clean = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
