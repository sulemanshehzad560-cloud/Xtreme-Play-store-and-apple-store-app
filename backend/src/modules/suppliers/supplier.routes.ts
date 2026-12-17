import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Container } from "../../container.js";
import { badRequest } from "../../lib/errors.js";
import { normalizePhone } from "../../lib/phone.js";
import { phoneInput, uuidParam } from "../../lib/schemas.js";
import { requireAuth } from "../../plugins/auth.js";
import { monthToDate, type Period } from "./supplier.service.js";
import type { Statement } from "./supplier-accounts.js";
import { statementCsv, statementFileName, statementHtml } from "./statement-render.js";

const tags = ["suppliers"];

const supplierFields = {
  name: z.string().trim().min(2).max(80),
  contactName: z.string().trim().max(80).nullish(),
  contactPhone: z.string().trim().max(20).nullish(),
  email: z.email().max(160).nullish().or(z.literal("").transform(() => null)),
  notes: z.string().trim().max(2000).nullish(),
  active: z.boolean().optional(),
};

/** From / to (ISO dates or times); this month in Abu Dhabi when left out. At most a year. */
const periodQuery = {
  from: z.iso.datetime({ offset: true }).or(z.iso.date()).optional(),
  to: z.iso.datetime({ offset: true }).or(z.iso.date()).optional(),
};
function period(q: { from?: string | undefined; to?: string | undefined }): Period {
  const month = monthToDate();
  const from = q.from ? new Date(q.from) : month.from;
  const to = q.to ? new Date(q.to) : q.from ? new Date(from.getTime() + 31 * 86_400_000) : month.to;
  if (!(from < to)) throw badRequest("bad_period", "The start must be before the end");
  if (to.getTime() - from.getTime() > 367 * 86_400_000) throw badRequest("bad_period", "Choose a period of a year or less");
  return { from, to };
}

const csvCell = (v: unknown) => {
  const s = String(v ?? "");
  // Leading = + - @ would run as a formula in Excel.
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** Admin: manage supplier companies and the logins their managers use. */
export async function supplierAdminRoutes(app: FastifyInstance, c: Container) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook("onRequest", requireAuth(c, "admin"));

  r.get("/admin/suppliers", { schema: { tags, summary: "Supplier companies with active staff, logins and jobs this month" } }, async () => c.suppliers.list());
  r.post("/admin/suppliers", { schema: { tags, summary: "Add a supplier company", body: z.object(supplierFields) } }, async (req, reply) =>
    reply.status(201).send(await c.suppliers.create(req.user.id, req.body)),
  );
  r.patch(
    "/admin/suppliers/:id",
    { schema: { tags, summary: "Edit, rename, pause or reactivate a supplier", params: uuidParam, body: z.object(supplierFields).partial() } },
    async (req) => c.suppliers.update(req.user.id, req.params.id, req.body),
  );
  r.get("/admin/suppliers/:id/logins", { schema: { tags, summary: "Who can sign in to the dashboard for this supplier", params: uuidParam } }, async (req) => {
    await c.suppliers.get(req.params.id);
    return c.suppliers.managers(req.params.id);
  });
  r.post(
    "/admin/suppliers/:id/logins",
    {
      schema: {
        tags,
        summary: "Let a mobile number sign in to the dashboard as this supplier",
        params: uuidParam,
        body: z.object({ phone: phoneInput, fullName: z.string().trim().min(2).max(80) }),
      },
    },
    async (req, reply) =>
      reply.status(201).send(await c.suppliers.addManager(req.user.id, req.params.id, { ...req.body, phone: normalizePhone(req.body.phone, c.env.OTP_DEFAULT_REGION) })),
  );
  r.delete(
    "/admin/suppliers/:id/logins/:userId",
    { schema: { tags, summary: "Remove a supplier login", params: z.object({ id: z.uuid(), userId: z.uuid() }) } },
    async (req, reply) => {
      await c.suppliers.removeManager(req.user.id, req.params.id, req.params.userId);
      return reply.status(204).send();
    },
  );

  // ---------------------------------------------------------------- money: rates, payments, adjustments
  const day = z.iso.date();
  r.get("/admin/suppliers/:id/account", { schema: { tags, summary: "The supplier's hourly rates and recorded payments / adjustments", params: uuidParam } }, async (req) =>
    c.supplierAccounts.account(req.params.id),
  );
  r.post(
    "/admin/suppliers/:id/rates",
    {
      schema: {
        tags,
        summary: "Set what Xtreme pays this supplier per staff hour, from a date on (same date replaces it)",
        params: uuidParam,
        body: z.object({ hourlyRateAed: z.number().min(0).max(10_000), effectiveFrom: day }),
      },
    },
    async (req, reply) => reply.status(201).send(await c.supplierAccounts.setRate(req.user.id, req.params.id, req.body)),
  );
  r.delete("/admin/suppliers/:id/rates/:rateId", { schema: { tags, summary: "Remove a rate", params: z.object({ id: z.uuid(), rateId: z.uuid() }) } }, async (req, reply) => {
    await c.supplierAccounts.deleteRate(req.user.id, req.params.id, req.params.rateId);
    return reply.status(204).send();
  });
  r.post(
    "/admin/suppliers/:id/entries",
    {
      schema: {
        tags,
        summary: "Record a payment to the supplier, or an adjustment (positive adds to what's owed, negative deducts)",
        params: uuidParam,
        body: z.object({
          kind: z.enum(["payment", "adjustment"]),
          amountAed: z.number().min(-1_000_000).max(1_000_000),
          entryDate: day,
          reference: z.string().trim().max(80).nullish(),
          note: z.string().trim().max(300).nullish(),
        }),
      },
    },
    async (req, reply) => reply.status(201).send(await c.supplierAccounts.addEntry(req.user.id, req.params.id, req.body)),
  );
  r.delete("/admin/suppliers/:id/entries/:entryId", { schema: { tags, summary: "Delete a payment or adjustment", params: z.object({ id: z.uuid(), entryId: z.uuid() }) } }, async (req, reply) => {
    await c.supplierAccounts.deleteEntry(req.user.id, req.params.id, req.params.entryId);
    return reply.status(204).send();
  });
}

/**
 * The supplier view. A supplier account sees its own company; an admin passes `supplierId`
 * to see exactly what that supplier sees.
 */
export async function supplierPortalRoutes(app: FastifyInstance, c: Container) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook("onRequest", requireAuth(c, "supplier", "admin"));
  const scope = z.object({ supplierId: z.uuid().optional(), ...periodQuery });

  r.get("/supplier/overview", { schema: { tags, summary: "Completed jobs, hours, rating and team status for the period", querystring: scope } }, async (req) => {
    const s = await c.suppliers.scopeFor(req.user, req.query.supplierId);
    return c.suppliers.overview(s.id, period(req.query));
  });

  r.get("/supplier/staff", { schema: { tags, summary: "The supplier's staff with their jobs, hours and rating", querystring: scope } }, async (req) => {
    const s = await c.suppliers.scopeFor(req.user, req.query.supplierId);
    return c.suppliers.staff(s.id, period(req.query));
  });


  // ---------------------------------------------------------------- statement of account
  // A supplier always gets their own. An admin picks one supplier, or leaves it out for all of them.
  async function statements(req: { user: { id: string; role: string }; query: { supplierId?: string | undefined; from?: string | undefined; to?: string | undefined } }) {
    const p = period(req.query);
    if (req.user.role === "admin" && !req.query.supplierId) {
      const all = await c.supplierAccounts.statementAll(p);
      return { overall: true, list: all.statements, all };
    }
    const s = await c.suppliers.scopeFor(req.user, req.query.supplierId);
    return { overall: false, list: [await c.supplierAccounts.statement(s.id, p)] as Statement[], all: null };
  }
  const stmtQuery = scope;
  r.get("/supplier/statement", { schema: { tags, summary: "Statement of account: work done, payments and the balance due", querystring: stmtQuery } }, async (req) => {
    const st = await statements(req);
    return st.overall ? st.all : st.list[0];
  });
  r.get("/supplier/statement.csv", { schema: { tags, summary: "Download the statement of account (CSV, opens in Excel)", querystring: stmtQuery } }, async (req, reply) => {
    const st = await statements(req);
    const name = statementFileName(st.overall ? null : st.list[0]!.supplier.name, { from: period(req.query).from.toISOString(), to: "" }, "csv");
    return reply.header("content-type", "text/csv; charset=utf-8").header("content-disposition", `attachment; filename="${name}"`).send(statementCsv(st.list, st.overall));
  });
  r.get("/supplier/statement.html", { schema: { tags, summary: "The statement of account, ready to print or save as PDF", querystring: stmtQuery } }, async (req, reply) => {
    const st = await statements(req);
    return reply.header("content-type", "text/html; charset=utf-8").header("cache-control", "no-store").send(statementHtml(st.list, st.overall));
  });

  const jobsQuery = scope.extend({
    status: z.string().max(200).optional(),
    staffId: z.uuid().optional(),
    limit: z.coerce.number().int().min(1).max(500).default(100),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
  });
  const statuses = (v: string | undefined) => v?.split(",").map((x) => x.trim()).filter(Boolean);

  r.get("/supplier/jobs", { schema: { tags, summary: "Jobs the supplier's staff worked, scheduled in the period", querystring: jobsQuery } }, async (req) => {
    const s = await c.suppliers.scopeFor(req.user, req.query.supplierId);
    return c.suppliers.jobs(s.id, period(req.query), { status: statuses(req.query.status), staffId: req.query.staffId, limit: req.query.limit, offset: req.query.offset });
  });

  r.get("/supplier/jobs.csv", { schema: { tags, summary: "Download the period's jobs as CSV", querystring: jobsQuery.omit({ limit: true, offset: true }) } }, async (req, reply) => {
    const s = await c.suppliers.scopeFor(req.user, req.query.supplierId);
    const { jobs } = await c.suppliers.jobs(s.id, period(req.query), { status: statuses(req.query.status), staffId: req.query.staffId, limit: 5000, offset: 0 });
    const head = ["Reference", "Service", "Area", "Status", "Scheduled", "Completed", "Hours", "Team", "Rating"];
    const lines = jobs.map((j) =>
      [j.reference, j.service, j.area, j.status, j.scheduledAt, j.completedAt ?? "", (j.durationMinutes / 60).toFixed(1), j.team.map((t) => t.displayName).join(" / "), j.rating ?? ""].map(csvCell).join(","),
    );
    const name = s.name.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "") || "supplier";
    return reply
      .header("content-type", "text/csv; charset=utf-8")
      .header("content-disposition", `attachment; filename="${name}-jobs.csv"`)
      .send([head.join(","), ...lines].join("\n"));
  });
}
