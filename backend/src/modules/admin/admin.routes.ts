import type { FastifyInstance } from "fastify";
import { breakerStats } from "../../lib/resilience.js";
import { catalogCache } from "../catalog/cache.js";
import { generatePassword } from "../../lib/password.js";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { and, count, eq, gte, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import type { Container } from "../../container.js";
import { bookingStatus, bookings, paymentStatus, payments, users } from "../../db/schema.js";
import { badRequest, notFound } from "../../lib/errors.js";
import { WhatsAppTemplates } from "../auth/whatsapp.js";
import { normalizePhone } from "../../lib/phone.js";
import { isoDate, phoneInput, uuidParam } from "../../lib/schemas.js";
import { requireAuth } from "../../plugins/auth.js";
import { adminStaffView } from "../staff/staff.service.js";
import { PROPERTY_SIZES, SERVICES, SIZE_LABELS, propertyTypesFor } from "../catalog/catalog.js";
import { pricing, type PricingConfig } from "../catalog/pricing.js";

const tags = ["admin"];

/** Back-office API for the dispatch dashboard. Admin role only. */
export async function adminRoutes(app: FastifyInstance, c: Container) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook("onRequest", requireAuth(c, "admin"));

  r.get("/admin/dashboard", { schema: { tags, summary: "Today at a glance" } }, async () => {
    const start = new Date();
    start.setUTCHours(-4, 0, 0, 0); // midnight Abu Dhabi (UTC+4)
    if (start.getTime() > Date.now()) start.setUTCDate(start.getUTCDate() - 1);
    const end = new Date(start.getTime() + 86_400_000);
    const byStatus = await c.db
      .select({ status: bookings.status, n: count() })
      .from(bookings)
      .where(and(gte(bookings.scheduledAt, start), lt(bookings.scheduledAt, end)))
      .groupBy(bookings.status);
    const [revenue] = await c.db
      .select({ minor: sql<number>`coalesce(sum(${payments.amountMinor} - ${payments.refundedMinor}), 0)::int` })
      .from(payments)
      .where(and(gte(payments.capturedAt, start), lt(payments.capturedAt, end)));
    const unpaid = sql`${bookings.pricing} = 'fixed' and coalesce(${bookings.priceAed}, 0) > 0 and ${bookings.paymentStatus} in ('unpaid', 'pending')`;
    const [awaiting] = await c.db.select({ n: count() }).from(bookings).where(and(eq(bookings.status, "requested"), sql`not (${unpaid})`));
    const [awaitingPay] = await c.db.select({ n: count() }).from(bookings).where(and(eq(bookings.status, "requested"), unpaid));
    return {
      today: Object.fromEntries(byStatus.map((s) => [s.status, s.n])),
      awaitingConfirmation: awaiting?.n ?? 0,
      awaitingPayment: awaitingPay?.n ?? 0,
      collectedTodayAed: (revenue?.minor ?? 0) / 100,
      staff: await c.staff.availability(),
    };
  });

  // Masked calls: count, talk minutes and estimated cost (two call legs per bridged call).
  r.get(
    "/admin/calls/summary",
    { schema: { tags, summary: "Masked calls in the last N days", querystring: z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }) } },
    async (req) => c.voice.summary(req.query.days),
  );

  // In-app calls: history with recordings, live calls, and hidden listen-only access.
  r.get(
    "/admin/calls",
    { schema: { tags, summary: "Recent in-app calls with recordings", querystring: z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) }) } },
    async (req) => ({ mode: c.calls.mode, calls: await c.calls.list(req.query.limit) }),
  );
  r.post("/admin/calls/:id/listen", { schema: { tags, summary: "Listen to a live call (hidden, listen-only)", params: uuidParam } }, async (req) => {
    const access = await c.calls.listen(req.params.id, req.user);
    await c.admin.audit(req.user.id, "call.listened", "call", req.params.id, {});
    return access;
  });

  // Bookings
  r.get(
    "/admin/bookings",
    {
      schema: {
        tags,
        summary: "Bookings by status and date",
        querystring: z.object({
          status: z
            .string()
            .optional()
            .transform((s) => s?.split(",").filter(Boolean))
            .pipe(z.array(z.enum(bookingStatus.enumValues)).optional()),
          from: isoDate.optional(),
          to: isoDate.optional(),
          limit: z.coerce.number().int().min(1).max(500).default(100),
        }),
      },
    },
    async (req) => c.bookings.listForAdmin(req.query),
  );
  r.post("/admin/bookings/:id/confirm", { schema: { tags, summary: "Confirm a requested booking", params: uuidParam } }, async (req) =>
    c.bookings.transition(req.params.id, req.user, "confirmed"),
  );
  // Auto / manual dispatch switch.
  r.get("/admin/dispatch", { schema: { tags, summary: "How jobs get a team: auto (shared out evenly) or manual" } }, async () => c.dispatch.settings());
  r.patch(
    "/admin/dispatch",
    {
      schema: {
        tags,
        summary: "Switch auto / manual assignment (switching to auto also assigns jobs already waiting)",
        body: z.object({
          mode: z.enum(["auto", "manual"]).optional(),
          defaultTeamSize: z.number().int().min(1).max(10).optional(),
          travelBufferMinutes: z.number().int().min(0).max(240).optional(),
          graceMinutes: z.number().int().min(0).max(240).optional(),
          latePenaltyAed: z.number().min(0).max(10_000).optional(),
        }),
      },
    },
    async (req) => c.dispatch.update(req.user.id, req.body),
  );
  r.post("/admin/dispatch/run", { schema: { tags, summary: "Auto-assign every upcoming job that is still waiting for a team" } }, async () => ({
    assigned: await c.dispatch.assignWaiting(),
  }));
  r.post(
    "/admin/bookings/:id/assign",
    {
      schema: {
        tags,
        summary: "Assign a team (first id is lead unless leadId is given)",
        params: uuidParam,
        body: z.object({ staffIds: z.array(z.uuid()).min(1).max(10), leadId: z.uuid().optional() }),
      },
    },
    async (req) => c.bookings.assign(req.params.id, req.user, req.body.staffIds, req.body.leadId),
  );
  r.post(
    "/admin/bookings/:id/status",
    {
      schema: {
        tags,
        summary: "Move a booking to any allowed status",
        params: uuidParam,
        body: z.object({ status: z.enum(bookingStatus.enumValues), reason: z.string().max(500).optional() }),
      },
    },
    async (req) => c.bookings.transition(req.params.id, req.user, req.body.status, { reason: req.body.reason }),
  );
  r.post(
    "/admin/bookings/:id/price",
    {
      schema: {
        tags,
        summary: "Set or change the price (e.g. a quote after inspection); the customer is notified and can pay",
        params: uuidParam,
        body: z.object({ priceAed: z.number().int().min(1).max(1_000_000), note: z.string().trim().max(200).optional() }),
      },
    },
    async (req) => c.bookings.setPrice(req.params.id, req.user, req.body.priceAed, req.body.note),
  );

  r.post(
    "/admin/bookings/:id/invoice/email",
    { schema: { tags, summary: "Email the tax invoice to the customer now (resend)", params: uuidParam } },
    async (req) => {
      const result = await c.invoices.resend(req.params.id);
      await c.admin.audit(req.user.id, "invoice.emailed", "booking", req.params.id, { to: result.sentTo, reason: result.reason ?? null });
      return result;
    },
  );

  // Staff
  r.get("/admin/staff", { schema: { tags, summary: "All staff with live status and position" } }, async () => c.staff.listForAdmin());
  const staffFields = {
    displayName: z.string().trim().min(2).max(60),
    employeeCode: z.string().trim().min(1).max(30),
    teamName: z.string().trim().max(60).nullish(),
    jobTitle: z.string().trim().max(60).nullish(),
    email: z.email().max(160).nullish().or(z.literal("").transform(() => null)),
    emergencyContactName: z.string().trim().max(80).nullish(),
    emergencyContactPhone: z.string().trim().max(20).nullish(),
    joinedOn: z.iso.date().nullish().or(z.literal("").transform(() => null)),
    notes: z.string().trim().max(2000).nullish(),
    skills: z.array(z.string().max(40)).max(30),
    photoUrl: z.url().nullish(),
    notifyNewOrders: z.boolean().optional(),
    // Third-party supplier working as Xtreme staff: never sees customers' phone numbers.
    isSupplier: z.boolean().optional(),
    supplierCompany: z.string().trim().max(80).nullish(),
    /** The supplier company they work for; null makes them Xtreme's own staff. */
    supplierId: z.uuid().nullish(),
  };
  /**
   * Resolves who a staff member works for. `supplierId` wins; the older isSupplier +
   * supplierCompany pair still works and is matched to (or creates) a supplier record.
   */
  const supplierLink = async (b: { isSupplier?: boolean | undefined; supplierCompany?: string | null | undefined; supplierId?: string | null | undefined }) => {
    if (b.supplierId !== undefined) {
      if (b.supplierId === null) return { isSupplier: false, supplierCompany: null, supplierId: null };
      const sup = await c.suppliers.get(b.supplierId);
      return { isSupplier: true, supplierCompany: sup.name, supplierId: sup.id };
    }
    if (b.isSupplier === false) return { isSupplier: false, supplierCompany: null, supplierId: null };
    if (b.supplierCompany) {
      const sup = await c.suppliers.findOrCreateByName(b.supplierCompany);
      return { isSupplier: true, supplierCompany: sup.name, supplierId: sup.id };
    }
    if (b.supplierCompany === null) return { supplierCompany: null, supplierId: null, ...(b.isSupplier !== undefined ? { isSupplier: b.isSupplier } : {}) };
    return b.isSupplier !== undefined ? { isSupplier: b.isSupplier } : {};
  };
  const staffPassword = z.string().min(8, "Use at least 8 characters").max(100);
  const optionalPhone = (v: string | null | undefined) => (v ? normalizePhone(v, c.env.OTP_DEFAULT_REGION) : v);

  r.post(
    "/admin/staff",
    {
      schema: {
        tags,
        summary: "Add a staff member. They sign in with their Staff ID (employee code) and the password set here.",
        body: z.object({ phone: phoneInput, ...staffFields, skills: staffFields.skills.default([]), password: staffPassword.optional() }),
      },
    },
    async (req, reply) => {
      const { phone, emergencyContactPhone, password, isSupplier, supplierCompany, supplierId, ...rest } = req.body;
      const created = await c.staff.create({
        ...rest,
        ...(await supplierLink({ isSupplier, supplierCompany, supplierId })),
        skills: [...new Set(rest.skills)].sort(),
        phone: normalizePhone(phone, c.env.OTP_DEFAULT_REGION),
        emergencyContactPhone: optionalPhone(emergencyContactPhone),
      });
      if (password) await c.staff.setPassword(created.userId, password);
      await c.admin.audit(req.user.id, "staff.created", "staff", created.userId, { name: created.displayName, employeeCode: created.employeeCode, passwordSet: Boolean(password) });
      return reply.status(201).send(await c.staff.detail(created.userId));
    },
  );
  r.get("/admin/staff/:id", { schema: { tags, summary: "A staff member's full record", params: uuidParam } }, async (req) => c.staff.detail(req.params.id));
  r.patch(
    "/admin/staff/:id",
    {
      schema: {
        tags,
        summary: "Edit a staff member's details, sign-in number, or deactivate them",
        params: uuidParam,
        body: z.object({ phone: phoneInput.optional(), active: z.boolean().optional(), ...staffFields }).partial(),
      },
    },
    async (req) => {
      const before = await c.staff.detail(req.params.id);
      const { phone, emergencyContactPhone, isSupplier, supplierCompany, supplierId, ...rest } = req.body;
      if (rest.skills) rest.skills = [...new Set(rest.skills)].sort();
      const newPhone = phone ? normalizePhone(phone, c.env.OTP_DEFAULT_REGION) : undefined;
      await c.staff.update(req.params.id, {
        ...rest,
        ...(await supplierLink({ isSupplier, supplierCompany, supplierId })),
        ...(newPhone && newPhone !== before.phone ? { phone: newPhone } : {}),
        ...(emergencyContactPhone !== undefined ? { emergencyContactPhone: optionalPhone(emergencyContactPhone) } : {}),
      });
      // Deactivated staff and changed numbers lose their current sessions immediately.
      if (req.body.active === false || (newPhone && newPhone !== before.phone)) await c.tokens.revokeAllForUser(req.params.id);
      const after = await c.staff.detail(req.params.id);
      const changed = Object.fromEntries(
        Object.keys(req.body)
          .filter((k) => {
            // Compare lists without regard to order (e.g. skills).
            const norm = (v: unknown) => JSON.stringify(Array.isArray(v) ? [...v].sort() : v ?? null);
            return norm((before as Record<string, unknown>)[k]) !== norm((after as Record<string, unknown>)[k]);
          })
          .map((k) => [k, { from: (before as Record<string, unknown>)[k] ?? null, to: (after as Record<string, unknown>)[k] ?? null }]),
      );
      if (Object.keys(changed).length) {
        const action = req.body.active === false ? "staff.deactivated" : req.body.active === true && !before.active ? "staff.activated" : "staff.updated";
        await c.admin.audit(req.user.id, action, "staff", req.params.id, changed);
      }
      return after;
    },
  );
  r.post(
    "/admin/staff/:id/password",
    {
      schema: {
        tags,
        summary: "Set or reset a staff member's app password (leave empty to generate one). Signs them out everywhere.",
        params: uuidParam,
        body: z.object({ password: staffPassword.optional() }).default({}),
      },
    },
    async (req) => {
      const generated = !req.body.password;
      const password = req.body.password ?? generatePassword();
      const { employeeCode } = await c.staff.setPassword(req.params.id, password);
      await c.tokens.revokeAllForUser(req.params.id);
      await c.admin.audit(req.user.id, "staff.password_set", "staff", req.params.id, { generated });
      // Shown to the admin once so they can hand it over; only the hash is stored.
      return { staffId: employeeCode, password, generated };
    },
  );
  r.get("/admin/staff.csv", { schema: { tags, summary: "Download the staff directory as CSV" } }, async (req, reply) => {
    const rows = await c.staff.listForAdmin();
    const cols = ["displayName", "employeeCode", "phone", "email", "jobTitle", "teamName", "skills", "joinedOn", "emergencyContactName", "emergencyContactPhone", "active", "status", "notes"] as const;
    const cell = (v: unknown) => {
      const text = Array.isArray(v) ? v.join("; ") : v == null ? "" : String(v);
      // Quote everything and neutralise formula prefixes so the file opens safely in Excel.
      return `"${(/^[=+\-@]/.test(text) ? `'${text}` : text).replace(/"/g, '""')}"`;
    };
    const csv = [cols.join(","), ...rows.map((r) => cols.map((k) => cell((r as Record<string, unknown>)[k])).join(","))].join("\r\n");
    await c.admin.audit(req.user.id, "staff.exported", "staff", null, { rows: rows.length });
    return reply
      .header("Content-Type", "text/csv; charset=utf-8")
      .header("Content-Disposition", `attachment; filename="xtreme-staff-${new Date().toISOString().slice(0, 10)}.csv"`)
      .send("\ufeff" + csv);
  });
  // Cash staff collected from customers and hold for Xtreme
  r.get("/admin/cash", { schema: { tags, summary: "Cash each staff member holds for Xtreme" } }, async () => c.cash.balances());
  r.get("/admin/staff/:id/cash", { schema: { tags, summary: "A staff member's cash account", params: uuidParam } }, async (req) => c.cash.account(req.params.id));
  r.post(
    "/admin/staff/:id/cash-handovers",
    {
      schema: {
        tags,
        summary: "Record cash a staff member handed to the office",
        params: uuidParam,
        body: z.object({ amountAed: z.number().positive().max(1_000_000), note: z.string().trim().max(300).nullish(), receivedAt: z.coerce.date().optional() }),
      },
    },
    async (req) => c.cash.recordHandover(req.user.id, req.params.id, { amountMinor: Math.round(req.body.amountAed * 100), note: req.body.note, receivedAt: req.body.receivedAt }),
  );
  r.delete(
    "/admin/cash-handovers/:id",
    { schema: { tags, summary: "Remove a cash handover recorded by mistake", params: uuidParam } },
    async (req) => c.cash.removeHandover(req.user.id, req.params.id),
  );

  r.get(
    "/admin/staff/:id/track",
    { schema: { tags, summary: "A staff member's route over a time range", params: uuidParam, querystring: z.object({ from: isoDate, to: isoDate }) } },
    async (req) => c.staff.history(req.params.id, req.query.from, req.query.to),
  );

  // Payments
  r.get(
    "/admin/payments",
    {
      schema: {
        tags,
        summary: "Payments",
        querystring: z.object({
          status: z
            .string()
            .optional()
            .transform((s) => s?.split(",").filter(Boolean))
            .pipe(z.array(z.enum(paymentStatus.enumValues)).optional()),
          limit: z.coerce.number().int().min(1).max(500).default(100),
        }),
      },
    },
    async (req) => c.payments.listForAdmin(req.query),
  );
  r.post(
    "/admin/payments/:id/refund",
    {
      schema: {
        tags,
        summary: "Refund a payment in full or in part",
        params: uuidParam,
        body: z.object({ amountAed: z.number().positive().max(1_000_000).optional(), reason: z.string().trim().min(3).max(300) }),
      },
    },
    async (req) =>
      c.payments.refund(req.params.id, req.user, {
        amountMinor: req.body.amountAed != null ? Math.round(req.body.amountAed * 100) : undefined,
        reason: req.body.reason,
      }),
  );

  r.delete(
    "/admin/payments/:id",
    { schema: { tags, summary: "Delete a payment attempt where no money was taken (test tries, abandoned checkouts)", params: uuidParam } },
    async (req) => {
      const gone = await c.payments.deleteAttempt(req.params.id, req.user);
      await c.admin.audit(req.user.id, "payment.deleted", "payment", gone.id, { bookingId: gone.bookingId, status: gone.status, amountAed: gone.amountAed });
      return gone;
    },
  );
  r.post(
    "/admin/payments/clear-attempts",
    { schema: { tags, summary: "Delete every payment attempt where no money was taken" } },
    async (req) => {
      const result = await c.payments.clearAttempts(req.user);
      await c.admin.audit(req.user.id, "payment.attempts_cleared", "payment", null, result);
      return result;
    },
  );

  // Customers
  r.post(
    "/admin/users/:id/block",
    { schema: { tags, summary: "Suspend or restore an account", params: uuidParam, body: z.object({ blocked: z.boolean() }) } },
    async (req, reply) => {
      const [u] = await c.db
        .update(users)
        .set({ blockedAt: req.body.blocked ? new Date() : null, updatedAt: new Date() })
        .where(and(eq(users.id, req.params.id), isNull(users.deletedAt)))
        .returning({ id: users.id });
      if (!u) throw notFound("User");
      if (req.body.blocked) await c.tokens.revokeAllForUser(u.id);
      await c.admin.audit(req.user.id, req.body.blocked ? "user.blocked" : "user.unblocked", "user", u.id);
      return reply.status(204).send();
    },
  );

  // Admin access (office managers and IT)
  r.get("/admin/admins", { schema: { tags, summary: "People with dashboard access" } }, async () => c.admin.listAdmins());
  r.post(
    "/admin/admins",
    { schema: { tags, summary: "Give a mobile number dashboard access", body: z.object({ phone: phoneInput, fullName: z.string().trim().min(2).max(80), email: z.email().optional() }) } },
    async (req, reply) => {
      const user = await c.admin.addAdmin(req.user.id, { ...req.body, phone: normalizePhone(req.body.phone, c.env.OTP_DEFAULT_REGION) });
      return reply.status(201).send({ id: user.id, fullName: user.fullName, phone: user.phone });
    },
  );
  r.delete("/admin/admins/:id", { schema: { tags, summary: "Remove someone's dashboard access", params: uuidParam } }, async (req, reply) => {
    await c.admin.removeAdmin(req.user.id, req.params.id);
    return reply.status(204).send();
  });

  // Customers
  r.get(
    "/admin/customers",
    { schema: { tags, summary: "Search customers", querystring: z.object({ q: z.string().max(80).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }) } },
    async (req) => c.admin.searchCustomers(req.query.q, req.query.limit),
  );

  // Company contacts shown in the app
  const contactFields = z.object({
    phone: z.string().trim().regex(/^\+\d{8,15}$/, "Use international format, e.g. +971501234567"),
    phoneDisplay: z.string().trim().min(5).max(30),
    landline: z.string().trim().regex(/^\+\d{8,15}$/, "Use international format, e.g. +97126756844"),
    landlineDisplay: z.string().trim().min(5).max(30),
    whatsapp: z.url().refine((u) => u.startsWith("https://wa.me/"), "Use a https://wa.me/ link"),
    email: z.email(),
    website: z.url(),
    addressLine1: z.string().trim().min(3).max(120),
    tagline: z.string().trim().min(3).max(120),
    materialsTitle: z.string().trim().min(3).max(80),
    materialsNote: z.string().trim().max(120),
    materialsTitleAr: z.string().trim().min(2).max(80),
    materialsNoteAr: z.string().trim().max(120),
    facebook: z.url(),
    instagram: z.url(),
  });
  r.get("/admin/settings/company", { schema: { tags, summary: "Company contact details shown in the app" } }, async () => c.admin.company());
  r.put(
    "/admin/settings/company",
    { schema: { tags, summary: "Update company contact details (the app picks them up within minutes)", body: contactFields.partial() } },
    async (req) => c.admin.updateCompany(req.user.id, req.body),
  );

  // Price list: fixed prices per service, property type and size (blank = quoted on a site visit), and the Tamara fee.
  r.get("/admin/pricing", { schema: { tags, summary: "Price list and what can be priced" } }, async () => ({
    ...pricing(),
    services: SERVICES.map((s) => ({ key: s.key, name: s.name, propertyTypes: propertyTypesFor(s) })),
    sizes: Object.fromEntries(Object.entries(PROPERTY_SIZES).map(([type, keys]) => [type, keys.map((key) => ({ key, label: SIZE_LABELS[key] ?? key }))])),
  }));
  const rate = z.object({ priceAed: z.number().int(), minutes: z.number().int(), cleaners: z.number().int() });
  r.put(
    "/admin/pricing",
    {
      schema: {
        tags,
        summary: "Update the price list (applies to new bookings at once)",
        body: z.object({
          rates: z.record(z.string(), z.record(z.string(), z.record(z.string(), rate))),
          tamaraFeePercent: z.number(),
          cardFeePercent: z.number().default(0),
          serviceFeeAed: z.number().default(0),
          serviceFeePercent: z.number().default(0),
          frequencyDiscountPercent: z.object({ weekly: z.number(), biweekly: z.number() }).default({ weekly: 0, biweekly: 0 }),
          referral: z.object({ friendAed: z.number(), rewardAed: z.number() }).default({ friendAed: 20, rewardAed: 20 }),
        }),
      },
    },
    async (req) => c.prices.update(req.user.id, req.body as PricingConfig),
  );

  // Server updates: redeploy the latest code on Render with one click (the hook URL stays on the server).
  r.get("/admin/deploy", { schema: { tags, summary: "Whether redeploying from the dashboard is set up, and the last request" } }, async () => {
    const [last] = await c.admin.auditList({ limit: 1, targetType: "deploy" });
    return { configured: Boolean(c.env.RENDER_DEPLOY_HOOK_URL), last: last ?? null };
  });
  r.post(
    "/admin/deploy",
    { config: { rateLimit: { max: 3, timeWindow: "10 minutes" } }, schema: { tags, summary: "Deploy the latest version of the server" } },
    async (req) => {
      const hook = c.env.RENDER_DEPLOY_HOOK_URL;
      if (!hook) throw badRequest("deploy_not_configured", "Add RENDER_DEPLOY_HOOK_URL on Render to deploy from here");
      const res = await fetch(hook, { method: "POST", signal: AbortSignal.timeout(15_000) });
      const body = (await res.json().catch(() => ({}))) as { deploy?: { id?: string } };
      if (!res.ok) throw badRequest("deploy_failed", `Render did not accept the deploy (${res.status})`);
      await c.admin.audit(req.user.id, "server.deploy_triggered", "deploy", body.deploy?.id ?? null);
      return { ok: true, deployId: body.deploy?.id ?? null };
    },
  );

  // WhatsApp sign-in codes: check and create the login template from the dashboard.
  const waTemplates = () =>
    c.env.WHATSAPP_TOKEN && c.env.WHATSAPP_BUSINESS_ACCOUNT_ID
      ? new WhatsAppTemplates({
          token: c.env.WHATSAPP_TOKEN,
          businessAccountId: c.env.WHATSAPP_BUSINESS_ACCOUNT_ID,
          template: c.env.WHATSAPP_OTP_TEMPLATE,
          apiVersion: c.env.WHATSAPP_API_VERSION,
        })
      : null;
  const waLanguages = () => [c.env.WHATSAPP_OTP_LANG, ...(c.env.WHATSAPP_OTP_LANG_AR ? [c.env.WHATSAPP_OTP_LANG_AR] : [])];

  r.get("/admin/whatsapp", { schema: { tags, summary: "WhatsApp sign-in code setup and template status" } }, async () => {
    const t = waTemplates();
    const base = {
      sending: Boolean(c.env.WHATSAPP_TOKEN && c.env.WHATSAPP_PHONE_NUMBER_ID),
      canManageTemplate: Boolean(t),
      template: c.env.WHATSAPP_OTP_TEMPLATE,
      languages: waLanguages(),
    };
    if (!t) return { ...base, templates: [], account: null, error: null };
    const account = await t.account().catch((err: Error) => ({ error: err.message }));
    try {
      return { ...base, templates: await t.status(), account, error: null };
    } catch (err) {
      return { ...base, templates: [], account, error: (err as Error).message };
    }
  });

  r.post(
    "/admin/whatsapp/login-template",
    { config: { rateLimit: { max: 5, timeWindow: "10 minutes" } }, schema: { tags, summary: "Create the WhatsApp sign-in code template" } },
    async (req) => {
      const t = waTemplates();
      if (!t) throw badRequest("whatsapp_not_configured", "Add WHATSAPP_TOKEN and WHATSAPP_BUSINESS_ACCOUNT_ID on Render first");
      const existing = await t.status().catch(() => []);
      const results = [];
      for (const language of waLanguages()) {
        const found = existing.find((x) => x.language === language);
        if (found) {
          results.push(found);
          continue;
        }
        try {
          results.push(await t.create(language));
        } catch (err) {
          throw badRequest("whatsapp_template_failed", `Meta refused the ${language} template: ${(err as Error).message}`);
        }
      }
      await c.admin.audit(req.user.id, "whatsapp.template_created", "whatsapp", c.env.WHATSAPP_OTP_TEMPLATE);
      return { templates: results };
    },
  );

  // IT: connected services, health and the audit trail
  r.get("/admin/system", { schema: { tags, summary: "Connected services and health checks" } }, async () => c.admin.system());
  r.get("/admin/traffic", { schema: { tags, summary: "Server load (CPU, event-loop delay) and junk traffic turned away" } }, async () => ({
    ...app.traffic.stats(),
    realtimeConnections: c.hub.connections(),
    memoryMb: Math.round(process.memoryUsage().rss / 1048576),
    // Outside services: "open" means calls are paused for 30 s after repeated failures.
    circuitBreakers: breakerStats(),
    backgroundQueue: c.notifications.queue.stats(),
    cache: catalogCache.stats(),
    database: { connections: c.pool.totalCount, idle: c.pool.idleCount, waiting: c.pool.waitingCount },
    sharedRateLimits: Boolean(c.env.REDIS_URL),
  }));
  r.get(
    "/admin/audit",
    {
      schema: {
        tags,
        summary: "Audit log of admin actions",
        querystring: z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), targetType: z.string().max(30).optional(), targetId: z.string().max(60).optional() }),
      },
    },
    async (req) => c.admin.auditList(req.query),
  );
}
