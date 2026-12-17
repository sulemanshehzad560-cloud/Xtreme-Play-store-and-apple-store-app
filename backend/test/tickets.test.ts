import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bookings, notifications } from "../src/db/schema.js";
import { bookPaid, createTestApp, resetDb, signInAs, signInPhone, nextPhone, type TestContext } from "./helpers.js";

let t: TestContext;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(() => t.app.close());
beforeEach(resetDb);

type Auth = Record<string, string>;
/** In-app notifications are sent in the background: wait for one with this title. */
async function notified(match: (title: string) => boolean) {
  for (let i = 0; i < 40; i++) {
    const rows = await t.c.db.select({ title: notifications.title }).from(notifications);
    if (rows.some((r) => match(r.title))) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}
const req = (method: "GET" | "POST" | "PATCH", url: string, auth: Auth, payload?: unknown) =>
  t.app.inject({ method, url, headers: auth, ...(payload ? { payload: payload as object } : {}) });

/** A paid job for a team of two, moved to `minutesAgo` before now (the start window counts from it). */
async function job(minutesAgo: number) {
  const admin = await signInAs(t, "admin");
  const lead = await signInAs(t, "staff", "Maria Lead");
  const helper = await signInAs(t, "staff", "Joy Helper");
  const customer = await signInPhone(t, nextPhone(), "Sara");
  const b = await bookPaid(t, customer.auth);
  expect((await req("POST", `/v1/admin/bookings/${b.id}/assign`, admin.auth, { staffIds: [lead.user.id, helper.user.id], leadId: lead.user.id })).statusCode).toBe(200);
  await t.c.db.update(bookings).set({ scheduledAt: new Date(Date.now() - minutesAgo * 60e3) }).where(eq(bookings.id, b.id));
  const go = async (...statuses: string[]) => {
    for (const status of statuses) {
      const res = await req("POST", `/v1/staff/jobs/${b.id}/status`, lead.auth, { status });
      expect(res.statusCode, res.body).toBe(200);
    }
  };
  return { admin, lead, helper, customer, b, go };
}

describe("start window", () => {
  it("penalises every team member when the job starts after booked time + 30 min", async () => {
    const { admin, lead, helper, b, go } = await job(50);
    const before = (await req("GET", `/v1/staff/jobs/${b.id}/support`, lead.auth)).json();
    expect(before.graceMinutes).toBe(30);
    expect(new Date(before.startBy).getTime()).toBeLessThan(Date.now());
    await go("en_route", "arrived", "in_progress");

    const list = (await req("GET", "/v1/admin/penalties", admin.auth)).json();
    expect(list.map((p: { staffId: string }) => p.staffId).sort()).toEqual([lead.user.id, helper.user.id].sort());
    expect(list[0]).toMatchObject({ status: "applied", amountAed: 25, reference: b.reference });
    expect(list[0].minutesLate).toBeGreaterThanOrEqual(19);
    expect(await notified((x) => x.includes("min late"))).toBe(true);
    // Staff see their own penalty on the job.
    expect((await req("GET", `/v1/staff/jobs/${b.id}/support`, helper.auth)).json().penalties).toHaveLength(1);
  });

  it("doesn't penalise a job started within the window, and the window is adjustable", async () => {
    const { admin, go } = await job(20);
    await go("en_route", "arrived", "in_progress");
    expect((await req("GET", "/v1/admin/penalties", admin.auth)).json()).toEqual([]);
    const s = (await req("PATCH", "/v1/admin/dispatch", admin.auth, { graceMinutes: 15, latePenaltyAed: 40 })).json();
    expect(s).toMatchObject({ graceMinutes: 15, latePenaltyAed: 40 });
  });

  it("puts the penalty on hold when the team reported a customer-side issue; support decides", async () => {
    const { admin, lead, b, go } = await job(55);
    await go("en_route", "arrived");
    const tk = await req("POST", "/v1/tickets", lead.auth, { bookingId: b.id, category: "customer_not_home", description: "Rang the bell for 20 minutes, no answer." });
    expect(tk.statusCode, tk.body).toBe(201);
    await go("in_progress");
    const held = (await req("GET", "/v1/admin/penalties?status=under_review", admin.auth)).json();
    expect(held).toHaveLength(2);

    // Support waives one and applies the other.
    expect((await req("PATCH", `/v1/admin/penalties/${held[0].id}`, admin.auth, { status: "waived", note: "Customer confirmed" })).json().status).toBe("waived");
    await req("PATCH", `/v1/admin/penalties/${held[1].id}`, admin.auth, { status: "applied" });
    const after = (await req("GET", `/v1/tickets/${tk.json().id}`, admin.auth)).json();
    expect(after.penalties.map((p: { status: string }) => p.status).sort()).toEqual(["applied", "waived"]);
  });

  it("a customer issue reported after a late start also puts the penalty on hold", async () => {
    const { admin, lead, b, go } = await job(60);
    await go("en_route", "arrived", "in_progress");
    expect((await req("GET", "/v1/admin/penalties?status=applied", admin.auth)).json()).toHaveLength(2);
    await req("POST", "/v1/tickets", lead.auth, { bookingId: b.id, category: "no_access", description: "Security didn't let us in." });
    expect((await req("GET", "/v1/admin/penalties?status=under_review", admin.auth)).json()).toHaveLength(2);
  });

  it("tells the office and the team once when a job passes its start window", async () => {
    const { b } = await job(45);
    expect(await t.c.punctuality.alertOverdue()).toBe(1);
    expect(await t.c.punctuality.alertOverdue()).toBe(0);
    expect(await notified((x) => x === `Start ${b.reference} now`)).toBe(true);
  });
});

describe("tickets", () => {
  it("lets staff report from their own jobs and the office answer and resolve", async () => {
    const { admin, lead, b } = await job(-120);
    const outsider = await signInAs(t, "staff", "Not On Job");
    expect((await req("POST", "/v1/tickets", outsider.auth, { bookingId: b.id, category: "other", description: "Something" })).statusCode).toBe(404);
    expect((await req("POST", "/v1/tickets", lead.auth, { category: "other", description: "No job" })).statusCode).toBe(400);

    const tk = (await req("POST", "/v1/tickets", lead.auth, { bookingId: b.id, category: "extra_work_requested", description: "Customer wants the balcony done too." })).json();
    expect(tk).toMatchObject({ reference: expect.stringMatching(/^TK-\d+$/), status: "open", customerSide: true });
    expect(tk.booking.reference).toBe(b.reference);
    expect(await notified((x) => x.startsWith(`New ticket ${tk.reference}`))).toBe(true);

    // Only the raiser and the office see it.
    expect((await req("GET", `/v1/tickets/${tk.id}`, outsider.auth)).statusCode).toBe(404);
    expect((await req("GET", "/v1/tickets", outsider.auth)).json()).toEqual([]);

    const replied = (await req("POST", `/v1/tickets/${tk.id}/messages`, admin.auth, { body: "Please quote it on site in the app." })).json();
    expect(replied.status).toBe("in_progress");
    expect(replied.messages[0]).toMatchObject({ authorName: "Xtreme support" });
    expect(await notified((x) => x === `Support replied on ${tk.reference}`)).toBe(true);
    await req("POST", `/v1/tickets/${tk.id}/messages`, lead.auth, { body: "Done, sent the quote." });

    const done = (await req("PATCH", `/v1/admin/tickets/${tk.id}`, admin.auth, { status: "resolved", resolution: "Extra work quoted and paid." })).json();
    expect(done).toMatchObject({ status: "resolved", resolution: "Extra work quoted and paid." });
    expect((await req("GET", "/v1/tickets?status=open,in_progress", admin.auth)).json()).toEqual([]);
    // Staff can't change a ticket's status.
    expect((await req("PATCH", `/v1/admin/tickets/${tk.id}`, lead.auth, { status: "closed" })).statusCode).toBe(403);
  });

  it("gives a supplier its own tickets only, and its staff's penalties come off its statement", async () => {
    const { admin, lead, b, go } = await job(50);
    const sparkle = (await req("POST", "/v1/admin/suppliers", admin.auth, { name: "Sparkle" })).json();
    const shine = (await req("POST", "/v1/admin/suppliers", admin.auth, { name: "Shine" })).json();
    await req("PATCH", `/v1/admin/staff/${lead.user.id}`, admin.auth, { supplierId: sparkle.id });
    await req("POST", `/v1/admin/suppliers/${sparkle.id}/rates`, admin.auth, { hourlyRateAed: 30, effectiveFrom: "2020-01-01" });
    const mk = async (supplierId: string) => {
      const phone = nextPhone();
      await req("POST", `/v1/admin/suppliers/${supplierId}/logins`, admin.auth, { phone, fullName: "Manager" });
      return signInPhone(t, phone, "Manager");
    };
    const sparkleMgr = await mk(sparkle.id);
    const shineMgr = await mk(shine.id);

    const own = await req("POST", "/v1/tickets", sparkleMgr.auth, { category: "supplier_issue", description: "Invoice for November is missing." });
    expect(own.statusCode, own.body).toBe(201);
    await req("POST", "/v1/tickets", sparkleMgr.auth, { bookingId: b.id, category: "other", description: "About this job" });
    // Shine's staff didn't work this job.
    expect((await req("POST", "/v1/tickets", shineMgr.auth, { bookingId: b.id, category: "other", description: "Not ours" })).statusCode).toBe(404);
    expect((await req("GET", "/v1/tickets", shineMgr.auth)).json()).toEqual([]);
    expect((await req("GET", "/v1/tickets", sparkleMgr.auth)).json()).toHaveLength(2);
    expect((await req("GET", `/v1/tickets/${own.json().id}`, shineMgr.auth)).statusCode).toBe(404);

    // The lead (Sparkle staff) starts late: the penalty comes off Sparkle's statement.
    await go("en_route", "arrived", "in_progress", "completed");
    const range = `from=${new Date(Date.now() - 86_400_000).toISOString()}&to=${new Date(Date.now() + 86_400_000).toISOString()}`;
    const st = (await req("GET", `/v1/supplier/statement?${range}`, sparkleMgr.auth)).json();
    const pen = st.lines.find((l: { type: string }) => l.type === "penalty");
    expect(pen).toMatchObject({ creditAed: 25, reference: b.reference });
    expect(st.totals.penaltiesAed).toBe(25);
    expect(st.totals.closingBalanceAed).toBe(Math.round((st.totals.workAed - 25) * 100) / 100);
  });
});
