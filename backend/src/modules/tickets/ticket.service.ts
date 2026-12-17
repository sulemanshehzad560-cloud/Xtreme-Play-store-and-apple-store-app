import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { bookingAssignments, bookings, staffProfiles, supportTickets, ticketMessages, users } from "../../db/schema.js";
import { badRequest, forbidden, notFound } from "../../lib/errors.js";
import type { NotificationService } from "../notifications/notification.service.js";
import { rooms, type RealtimeHub } from "../tracking/realtime.js";
import { serviceName } from "../catalog/catalog.js";
import { CUSTOMER_SIDE, type PunctualityService } from "./punctuality.js";

type Ticket = typeof supportTickets.$inferSelect;
type Category = Ticket["category"];
type Status = Ticket["status"];
type Actor = { id: string; role: string };

export const CATEGORY_LABEL: Record<Category, string> = {
  customer_not_home: "Customer not home",
  no_access: "Can't get in (no access / parking / security)",
  customer_delayed: "Customer asked us to wait or start later",
  extra_work_requested: "Customer asked for extra work",
  payment_issue: "Payment problem",
  safety_concern: "Safety concern",
  supplier_issue: "Supplier issue",
  other: "Other",
};

/**
 * Basic support desk. Staff report issues from a job (mostly on the customer's side), supplier
 * companies raise their own issues, and the office's support team answers and resolves them.
 * Each side only sees its own tickets; the office sees all of them.
 */
export class TicketService {
  constructor(
    private readonly db: Database,
    private readonly notifications: NotificationService,
    private readonly hub: RealtimeHub,
    private readonly punctuality: PunctualityService,
  ) {}

  private async supplierOf(actor: Actor) {
    if (actor.role === "supplier") {
      const [u] = await this.db.select({ s: users.supplierId }).from(users).where(eq(users.id, actor.id));
      if (!u?.s) throw forbidden("This login isn't linked to a supplier.", "no_supplier");
      return u.s;
    }
    if (actor.role === "staff") {
      const [p] = await this.db.select({ s: staffProfiles.supplierId }).from(staffProfiles).where(eq(staffProfiles.userId, actor.id));
      return p?.s ?? null;
    }
    return null;
  }

  async create(actor: Actor, input: { bookingId?: string | null | undefined; category: Category; description: string }) {
    const supplierId = await this.supplierOf(actor);
    if (actor.role === "staff") {
      if (!input.bookingId) throw badRequest("booking_required", "Report the issue from the job it's about");
      if (input.category === "supplier_issue") throw badRequest("bad_category", "Choose what happened on the job");
      const [onTeam] = await this.db
        .select({ id: bookingAssignments.staffId })
        .from(bookingAssignments)
        .where(and(eq(bookingAssignments.bookingId, input.bookingId), eq(bookingAssignments.staffId, actor.id)));
      if (!onTeam) throw notFound("Job");
    }
    if (actor.role === "supplier" && input.bookingId) {
      // Only jobs their own staff worked.
      const [ok] = await this.db
        .select({ id: bookingAssignments.bookingId })
        .from(bookingAssignments)
        .innerJoin(staffProfiles, eq(staffProfiles.userId, bookingAssignments.staffId))
        .where(and(eq(bookingAssignments.bookingId, input.bookingId), eq(staffProfiles.supplierId, supplierId!)))
        .limit(1);
      if (!ok) throw notFound("Job");
    }
    const [t] = await this.db
      .insert(supportTickets)
      .values({
        bookingId: input.bookingId ?? null,
        raisedBy: actor.id,
        raisedByRole: actor.role as Ticket["raisedByRole"],
        supplierId,
        category: input.category,
        description: input.description,
      })
      .returning();
    if (t!.bookingId && (CUSTOMER_SIDE as readonly string[]).includes(t!.category)) await this.punctuality.holdForReview(t!.bookingId);
    const ref = t!.bookingId ? (await this.db.select({ r: bookings.reference }).from(bookings).where(eq(bookings.id, t!.bookingId)))[0]?.r : null;
    void this.notifications.notifyAdmins({
      title: `New ticket ${t!.reference}: ${CATEGORY_LABEL[t!.category]}`,
      body: `${ref ? `${ref} · ` : ""}${t!.description.slice(0, 140)}`,
      data: { type: "ticket", ticketId: t!.id },
    });
    this.hub.emit(rooms.admins, "ticket:updated", { ticketId: t!.id });
    return this.get(actor, t!.id);
  }

  private async visible(actor: Actor) {
    if (actor.role === "admin") return undefined;
    if (actor.role === "supplier") return eq(supportTickets.supplierId, (await this.supplierOf(actor))!);
    if (actor.role === "staff") return eq(supportTickets.raisedBy, actor.id);
    throw forbidden();
  }

  async list(actor: Actor, filter: { status?: Status[] | undefined; bookingId?: string | undefined; limit: number }) {
    const scope = await this.visible(actor);
    const rows = await this.db
      .select({ t: supportTickets, reference: bookings.reference, raisedByName: users.fullName, messages: sql<number>`(select count(*)::int from ${ticketMessages} m where m.ticket_id = ${supportTickets.id})` })
      .from(supportTickets)
      .leftJoin(bookings, eq(bookings.id, supportTickets.bookingId))
      .leftJoin(users, eq(users.id, supportTickets.raisedBy))
      .where(and(scope, filter.status?.length ? inArray(supportTickets.status, filter.status) : undefined, filter.bookingId ? eq(supportTickets.bookingId, filter.bookingId) : undefined))
      .orderBy(desc(supportTickets.updatedAt))
      .limit(filter.limit);
    return rows.map((r) => ({ ...ticketView(r.t), bookingReference: r.reference, raisedByName: r.raisedByName, replies: r.messages }));
  }

  async get(actor: Actor, id: string) {
    const scope = await this.visible(actor);
    const [row] = await this.db
      .select({ t: supportTickets, reference: bookings.reference, serviceKey: bookings.serviceKey, scheduledAt: bookings.scheduledAt, area: sql<string | null>`${bookings.address}->>'area'`, raisedByName: users.fullName })
      .from(supportTickets)
      .leftJoin(bookings, eq(bookings.id, supportTickets.bookingId))
      .leftJoin(users, eq(users.id, supportTickets.raisedBy))
      .where(and(eq(supportTickets.id, id), scope));
    if (!row) throw notFound("Ticket");
    const messages = await this.db
      .select({ m: ticketMessages, name: users.fullName })
      .from(ticketMessages)
      .leftJoin(users, eq(users.id, ticketMessages.authorId))
      .where(eq(ticketMessages.ticketId, id))
      .orderBy(ticketMessages.createdAt);
    return {
      ...ticketView(row.t),
      raisedByName: row.raisedByName,
      booking: row.t.bookingId
        ? { id: row.t.bookingId, reference: row.reference, service: row.serviceKey ? serviceName(row.serviceKey) : null, scheduledAt: row.scheduledAt?.toISOString() ?? null, area: row.area }
        : null,
      messages: messages.map((x) => ({
        id: x.m.id,
        authorRole: x.m.authorRole,
        // The office answers as "Xtreme support"; names of people on other sides stay as they are.
        authorName: x.m.authorRole === "admin" ? "Xtreme support" : (x.name ?? "Staff"),
        mine: x.m.authorId === actor.id,
        body: x.m.body,
        createdAt: x.m.createdAt.toISOString(),
      })),
      penalties: row.t.bookingId ? await this.punctuality.forBooking(row.t.bookingId, actor.role === "staff" ? actor.id : undefined) : [],
    };
  }

  async reply(actor: Actor, id: string, body: string) {
    const t = await this.get(actor, id);
    if (t.status === "closed") throw badRequest("ticket_closed", "This ticket is closed. Open a new one if there's more to add.");
    await this.db.insert(ticketMessages).values({ ticketId: id, authorId: actor.id, authorRole: actor.role as Ticket["raisedByRole"], body });
    const reopened = actor.role !== "admin" && t.status === "resolved";
    await this.db
      .update(supportTickets)
      .set({
        updatedAt: new Date(),
        ...(actor.role === "admin" && t.status === "open" ? { status: "in_progress" as const, handledBy: actor.id } : {}),
        ...(reopened ? { status: "open" as const, resolvedAt: null } : {}),
      })
      .where(eq(supportTickets.id, id));
    if (actor.role === "admin") await this.tellRaiser(id, `Support replied on ${t.reference}`, body.slice(0, 140));
    else void this.notifications.notifyAdmins({ title: `Reply on ticket ${t.reference}`, body: body.slice(0, 140), data: { type: "ticket", ticketId: id } });
    this.hub.emit(rooms.admins, "ticket:updated", { ticketId: id });
    return this.get(actor, id);
  }

  /** The office moves a ticket along: in progress, resolved (with what was done) or closed. */
  async update(actor: Actor, id: string, patch: { status?: Status | undefined; resolution?: string | null | undefined }) {
    const before = await this.get(actor, id);
    const now = new Date();
    await this.db
      .update(supportTickets)
      .set({
        updatedAt: now,
        handledBy: actor.id,
        ...(patch.status ? { status: patch.status, resolvedAt: patch.status === "resolved" || patch.status === "closed" ? now : null } : {}),
        ...(patch.resolution !== undefined ? { resolution: patch.resolution } : {}),
      })
      .where(eq(supportTickets.id, id));
    if (patch.status && patch.status !== before.status && (patch.status === "resolved" || patch.status === "closed")) {
      await this.tellRaiser(id, `Ticket ${before.reference} ${patch.status}`, patch.resolution ?? before.resolution ?? "Support has dealt with your ticket.");
    }
    this.hub.emit(rooms.admins, "ticket:updated", { ticketId: id });
    return this.get(actor, id);
  }

  private async tellRaiser(id: string, title: string, body: string) {
    const [t] = await this.db.select().from(supportTickets).where(eq(supportTickets.id, id));
    if (!t) return;
    // A supplier's tickets reach every login of that supplier; staff tickets reach the staff member.
    const to = t.raisedByRole === "supplier" && t.supplierId
      ? (await this.db.select({ id: users.id }).from(users).where(and(eq(users.supplierId, t.supplierId), eq(users.role, "supplier")))).map((u) => u.id)
      : t.raisedBy
        ? [t.raisedBy]
        : [];
    void this.notifications.notify(to, { title, body, data: { type: "ticket", ticketId: id, ...(t.bookingId ? { bookingId: t.bookingId } : {}) } });
  }
}

export function ticketView(t: Ticket) {
  return {
    id: t.id,
    reference: t.reference,
    bookingId: t.bookingId,
    raisedByRole: t.raisedByRole,
    category: t.category,
    categoryLabel: CATEGORY_LABEL[t.category],
    customerSide: (CUSTOMER_SIDE as readonly string[]).includes(t.category),
    description: t.description,
    status: t.status,
    resolution: t.resolution,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
    resolvedAt: t.resolvedAt?.toISOString() ?? null,
  };
}
