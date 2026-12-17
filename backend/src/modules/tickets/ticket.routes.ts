import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Container } from "../../container.js";
import { and, eq } from "drizzle-orm";
import { bookingAssignments, bookings, supportTickets } from "../../db/schema.js";
import { notFound } from "../../lib/errors.js";
import { uuidParam } from "../../lib/schemas.js";
import { requireAuth } from "../../plugins/auth.js";
import { CATEGORY_LABEL } from "./ticket.service.js";

const tags = ["support tickets"];
const category = z.enum(supportTickets.category.enumValues);
const statusList = z
  .string()
  .max(100)
  .optional()
  .transform((s) => s?.split(",").filter(Boolean))
  .pipe(z.array(z.enum(supportTickets.status.enumValues)).optional());
const description = z.string().trim().min(3).max(2000);
const replyBody = z.object({ body: z.string().trim().min(1).max(2000) });
const listQuery = z.object({ status: statusList, bookingId: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(300).default(100) });

/** Tickets: staff (from a job), suppliers and the office, each through the same endpoints. */
export async function ticketRoutes(app: FastifyInstance, c: Container) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook("onRequest", requireAuth(c, "staff", "supplier", "admin"));

  r.get("/tickets/categories", { schema: { tags, summary: "Ticket categories and their labels" } }, async () =>
    Object.entries(CATEGORY_LABEL).map(([key, label]) => ({ key, label })),
  );
  r.get("/tickets", { schema: { tags, summary: "Tickets I can see: my own (staff), my company's (supplier) or all (office)", querystring: listQuery } }, async (req) =>
    c.tickets.list(req.user, req.query),
  );
  r.post(
    "/tickets",
    {
      schema: {
        tags,
        summary: "Raise a ticket. Staff raise it from the job it's about; suppliers about any of their jobs, or none.",
        body: z.object({ bookingId: z.uuid().nullish(), category, description }),
      },
    },
    async (req, reply) => reply.status(201).send(await c.tickets.create(req.user, req.body)),
  );
  r.get("/tickets/:id", { schema: { tags, summary: "A ticket with its replies", params: uuidParam } }, async (req) => c.tickets.get(req.user, req.params.id));
  r.post("/tickets/:id/messages", { schema: { tags, summary: "Reply on a ticket", params: uuidParam, body: replyBody } }, async (req) =>
    c.tickets.reply(req.user, req.params.id, req.body.body),
  );
}

export async function ticketAdminRoutes(app: FastifyInstance, c: Container) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook("onRequest", requireAuth(c, "admin"));

  r.patch(
    "/admin/tickets/:id",
    {
      schema: {
        tags,
        summary: "Move a ticket along: in progress, resolved (with what was done) or closed",
        params: uuidParam,
        body: z.object({ status: z.enum(supportTickets.status.enumValues).optional(), resolution: z.string().trim().max(2000).nullish() }),
      },
    },
    async (req) => c.tickets.update(req.user, req.params.id, req.body),
  );
  r.get(
    "/admin/penalties",
    {
      schema: {
        tags,
        summary: "Lateness penalties (job started after the start window)",
        querystring: z.object({ status: z.enum(["applied", "under_review", "waived"]).optional(), staffId: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(500).default(200) }),
      },
    },
    async (req) => c.punctuality.list(req.query),
  );
  r.patch(
    "/admin/penalties/:id",
    {
      schema: { tags, summary: "Apply or waive a penalty", params: uuidParam, body: z.object({ status: z.enum(["applied", "waived"]), note: z.string().trim().max(300).nullish() }) },
    },
    async (req) => c.punctuality.decide(req.user.id, req.params.id, req.body.status, req.body.note),
  );
}

/** The staff app's view of one job's start window, its penalties and its tickets. */
export async function staffSupportRoutes(app: FastifyInstance, c: Container) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook("onRequest", requireAuth(c, "staff"));
  r.get("/staff/jobs/:id/support", { schema: { tags, summary: "Start-by time, my penalties and the issues reported on this job", params: uuidParam } }, async (req) => {
    const [job] = await c.db
      .select({ scheduledAt: bookings.scheduledAt })
      .from(bookingAssignments)
      .innerJoin(bookings, eq(bookings.id, bookingAssignments.bookingId))
      .where(and(eq(bookingAssignments.bookingId, req.params.id), eq(bookingAssignments.staffId, req.user.id)));
    if (!job) throw notFound("Job");
    return {
      ...(await c.punctuality.window(job.scheduledAt)),
      penalties: await c.punctuality.forBooking(req.params.id, req.user.id),
      tickets: await c.tickets.list(req.user, { bookingId: req.params.id, limit: 50 }),
    };
  });
}
