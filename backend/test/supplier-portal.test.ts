import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bookPaid, createTestApp, nextPhone, resetDb, signInAs, signInPhone, type TestContext } from "./helpers.js";

let t: TestContext;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(() => t.app.close());
beforeEach(resetDb);

type Auth = Record<string, string>;
const req = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, auth: Auth, payload?: unknown) =>
  t.app.inject({ method, url, headers: auth, ...(payload ? { payload: payload as object } : {}) });

/** Two suppliers with one staff member each, and a completed, rated job for each. */
async function setup() {
  const admin = await signInAs(t, "admin");
  const sparkle = (await req("POST", "/v1/admin/suppliers", admin.auth, { name: "Sparkle Partners LLC", contactName: "Maria" })).json();
  const shine = (await req("POST", "/v1/admin/suppliers", admin.auth, { name: "Shine Co" })).json();
  const ana = await signInAs(t, "staff", "Ana Sparkle");
  const joy = await signInAs(t, "staff", "Joy Shine");
  await req("PATCH", `/v1/admin/staff/${ana.user.id}`, admin.auth, { supplierId: sparkle.id });
  await req("PATCH", `/v1/admin/staff/${joy.user.id}`, admin.auth, { supplierId: shine.id });

  const customer = await signInPhone(t, "+971501239999", "Sara Customer");
  async function completeJob(staff: { user: { id: string }; auth: Auth }, rating: number, comment?: string) {
    const b = await bookPaid(t, customer.auth);
    const asg = await req("POST", `/v1/admin/bookings/${b.id}/assign`, admin.auth, { staffIds: [staff.user.id], leadId: staff.user.id });
    expect(asg.statusCode, asg.body).toBe(200);
    for (const status of ["en_route", "arrived", "in_progress", "completed"]) {
      const res = await req("POST", `/v1/staff/jobs/${b.id}/status`, staff.auth, { status });
      expect(res.statusCode, res.body).toBe(200);
    }
    const rev = await req("POST", `/v1/bookings/${b.id}/review`, customer.auth, { rating, ...(comment ? { comment } : {}) });
    expect(rev.statusCode, rev.body).toBeLessThan(300);
    return b;
  }
  const anaJob = await completeJob(ana, 5, "Great job! Call me on 0501239999");
  const joyJob = await completeJob(joy, 3);

  // A login for Sparkle's manager.
  const managerPhone = nextPhone();
  const login = await req("POST", `/v1/admin/suppliers/${sparkle.id}/logins`, admin.auth, { phone: managerPhone, fullName: "Maria Manager" });
  expect(login.statusCode, login.body).toBe(201);
  const manager = await signInPhone(t, managerPhone, "Maria Manager");
  expect(manager.user.role).toBe("supplier");
  return { admin, sparkle, shine, ana, joy, customer, anaJob, joyJob, manager };
}

// Wide enough to include the jobs booked a couple of days ahead.
const range = () => `from=${new Date(Date.now() - 86_400_000).toISOString()}&to=${new Date(Date.now() + 10 * 86_400_000).toISOString()}`;

describe("supplier view", () => {
  it("shows a supplier only their own staff and jobs, without customer details or prices", async () => {
    const { manager, ana, anaJob, joyJob } = await setup();

    const staff = (await req("GET", "/v1/supplier/staff", manager.auth)).json();
    expect(staff.map((s: { id: string }) => s.id)).toEqual([ana.user.id]);
    expect(staff[0]).toMatchObject({ displayName: "Ana Sparkle", completedJobs: 1, averageRating: 5 });

    const overview = (await req("GET", "/v1/supplier/overview", manager.auth)).json();
    expect(overview.supplier.name).toBe("Sparkle Partners LLC");
    expect(overview.jobs).toMatchObject({ completed: 1, averageRating: 5, ratings: 1 });

    // The default period (this month) lists the same jobs the totals count.
    expect((await req("GET", "/v1/supplier/jobs", manager.auth)).json().total).toBe(overview.jobs.completed);
    const jobs = (await req("GET", `/v1/supplier/jobs?${range()}`, manager.auth)).json();
    expect(jobs.total).toBe(1);
    expect(jobs.jobs[0]).toMatchObject({ id: anaJob.id, status: "completed", rating: 5 });
    expect(jobs.jobs.map((j: { id: string }) => j.id)).not.toContain(joyJob.id);
    const body = JSON.stringify(jobs);
    // No customer name, phone (also inside the review comment), exact address or price.
    expect(body).not.toContain("Sara");
    expect(body).not.toContain("501239999");
    expect(body).not.toMatch(/priceAed|customer|building|street/);

    const csv = await req("GET", `/v1/supplier/jobs.csv?${range()}`, manager.auth);
    expect(csv.statusCode).toBe(200);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.body).toContain(anaJob.reference);
    expect(csv.body).not.toContain(joyJob.reference);
  });

  it("never lets a supplier see another supplier, the admin API or a booking", async () => {
    const { manager, shine, joyJob, anaJob } = await setup();
    expect((await req("GET", `/v1/supplier/overview?supplierId=${shine.id}`, manager.auth)).statusCode).toBe(404);
    expect((await req("GET", "/v1/admin/suppliers", manager.auth)).statusCode).toBe(403);
    expect((await req("GET", "/v1/admin/bookings", manager.auth)).statusCode).toBe(403);
    expect((await req("GET", "/v1/admin/staff", manager.auth)).statusCode).toBe(403);
    expect((await req("GET", `/v1/bookings/${joyJob.id}`, manager.auth)).statusCode).toBe(404);
    expect((await req("GET", `/v1/bookings/${anaJob.id}`, manager.auth)).statusCode).toBe(404);
    expect((await req("GET", `/v1/bookings/${anaJob.id}/messages`, manager.auth)).statusCode).toBe(404);
    // A supplier account can't book either.
    const booking = await req("POST", "/v1/bookings", manager.auth, { serviceKey: "sofa" });
    expect([400, 403]).toContain(booking.statusCode);
  });

  it("lets an admin switch into any supplier's view, and requires choosing one", async () => {
    const { admin, sparkle, shine, joy } = await setup();
    expect((await req("GET", "/v1/supplier/overview", admin.auth)).json().error.code).toBe("supplier_required");
    const shineStaff = (await req("GET", `/v1/supplier/staff?supplierId=${shine.id}`, admin.auth)).json();
    expect(shineStaff.map((s: { id: string }) => s.id)).toEqual([joy.user.id]);
    const sparkleView = (await req("GET", `/v1/supplier/overview?supplierId=${sparkle.id}`, admin.auth)).json();
    expect(sparkleView.supplier.id).toBe(sparkle.id);

    const list = (await req("GET", "/v1/admin/suppliers", admin.auth)).json();
    expect(list.find((s: { id: string }) => s.id === sparkle.id)).toMatchObject({ activeStaff: 1, logins: 1, completedThisMonth: expect.any(Number) });
  });

  it("cuts a supplier's access when the login is removed or the supplier is paused", async () => {
    const { admin, sparkle, manager } = await setup();
    const logins = (await req("GET", `/v1/admin/suppliers/${sparkle.id}/logins`, admin.auth)).json();
    expect(logins).toHaveLength(1);

    expect((await req("PATCH", `/v1/admin/suppliers/${sparkle.id}`, admin.auth, { active: false })).statusCode).toBe(200);
    const again = await signInPhone(t, manager.phone, "Maria Manager");
    expect((await req("GET", "/v1/supplier/overview", again.auth)).json().error.code).toBe("supplier_inactive");
    await req("PATCH", `/v1/admin/suppliers/${sparkle.id}`, admin.auth, { active: true });

    expect((await req("DELETE", `/v1/admin/suppliers/${sparkle.id}/logins/${logins[0].id}`, admin.auth)).statusCode).toBe(204);
    const after = await signInPhone(t, manager.phone, "Maria Manager");
    expect(after.user.role).toBe("customer");
    expect((await req("GET", "/v1/supplier/overview", after.auth)).statusCode).toBe(403);
  });

  it("refuses supplier logins for staff, admins and customers who have booked", async () => {
    const { admin, sparkle, ana, customer } = await setup();
    const add = (phone: string) => req("POST", `/v1/admin/suppliers/${sparkle.id}/logins`, admin.auth, { phone, fullName: "Someone" });
    expect((await add(ana.phone)).json().error.code).toBe("is_staff");
    expect((await add(admin.phone)).json().error.code).toBe("is_admin");
    expect((await add(customer.phone)).json().error.code).toBe("is_customer");
  });

  it("links staff by supplier record, and still accepts the older company-name field", async () => {
    const admin = await signInAs(t, "admin");
    const lead = await signInAs(t, "staff", "Lead");
    const res = (await req("PATCH", `/v1/admin/staff/${lead.user.id}`, admin.auth, { isSupplier: true, supplierCompany: "sparkle partners llc" })).json();
    const sup = (await req("GET", "/v1/admin/suppliers", admin.auth)).json();
    expect(sup).toHaveLength(1);
    expect(res).toMatchObject({ isSupplier: true, supplierId: sup[0].id });
    // Same company in different letter case: no duplicate supplier.
    const other = await signInAs(t, "staff", "Other");
    await req("PATCH", `/v1/admin/staff/${other.user.id}`, admin.auth, { isSupplier: true, supplierCompany: "Sparkle Partners LLC" });
    expect((await req("GET", "/v1/admin/suppliers", admin.auth)).json()).toHaveLength(1);
    // Back to Xtreme's own staff.
    expect((await req("PATCH", `/v1/admin/staff/${lead.user.id}`, admin.auth, { supplierId: null })).json()).toMatchObject({ isSupplier: false, supplierId: null, supplierCompany: null });
    // Renaming the supplier updates the company name on its staff.
    await req("PATCH", `/v1/admin/suppliers/${sup[0].id}`, admin.auth, { name: "Sparkle Group" });
    expect((await req("GET", `/v1/admin/staff/${other.user.id}`, admin.auth)).json().supplierCompany).toBe("Sparkle Group");
    expect((await req("POST", "/v1/admin/suppliers", admin.auth, { name: "sparkle group" })).json().error.code).toBe("supplier_exists");
  });
});

describe("statement of account", () => {
  const today = () => new Date(Date.now() + 4 * 3600e3).toISOString().slice(0, 10);

  it("prices work at the supplier's rate, takes off payments and brings the balance forward", async () => {
    const { admin, sparkle, shine, manager, anaJob } = await setup();
    expect((await req("POST", `/v1/admin/suppliers/${sparkle.id}/rates`, admin.auth, { hourlyRateAed: 30, effectiveFrom: "2020-01-01" })).statusCode).toBe(201);
    // An older payment, before the period: it goes into the balance brought forward.
    await req("POST", `/v1/admin/suppliers/${sparkle.id}/entries`, admin.auth, { kind: "payment", amountAed: 5, entryDate: "2021-03-01", reference: "OLD" });
    const pay = await req("POST", `/v1/admin/suppliers/${sparkle.id}/entries`, admin.auth, { kind: "payment", amountAed: 10, entryDate: today(), reference: "TRF-1" });
    expect(pay.statusCode, pay.body).toBe(201);
    await req("POST", `/v1/admin/suppliers/${sparkle.id}/entries`, admin.auth, { kind: "adjustment", amountAed: -2.5, entryDate: today(), note: "Late arrival" });
    // A payment must be positive.
    expect((await req("POST", `/v1/admin/suppliers/${sparkle.id}/entries`, admin.auth, { kind: "payment", amountAed: -1, entryDate: today() })).statusCode).toBe(400);

    const st = (await req("GET", `/v1/supplier/statement?${range()}`, manager.auth)).json();
    expect(st.supplier.name).toBe("Sparkle Partners LLC");
    expect(st.openingBalanceAed).toBe(-5);
    const job = st.lines.find((l: { type: string }) => l.type === "job");
    expect(job.reference).toBe(anaJob.reference);
    expect(job.rateAed).toBe(30);
    const work = Math.round(job.staffHours * 30 * 100) / 100;
    expect(job.debitAed).toBe(work);
    expect(st.totals).toMatchObject({ jobs: 1, workAed: work, paymentsAed: 10, adjustmentsAed: -2.5 });
    expect(st.totals.closingBalanceAed).toBe(Math.round((-5 + work - 10 - 2.5) * 100) / 100);
    expect(st.lines.at(-1).balanceAed).toBe(st.totals.closingBalanceAed);
    expect(st.jobsWithoutRate).toBe(0);
    // Never the customer's details or the job's price.
    expect(JSON.stringify(st)).not.toMatch(/Sara|501239999|priceAed/);

    // The supplier can't see another supplier's statement, or change anything.
    expect((await req("GET", `/v1/supplier/statement?supplierId=${shine.id}`, manager.auth)).statusCode).toBe(404);
    expect((await req("POST", `/v1/admin/suppliers/${sparkle.id}/entries`, manager.auth, { kind: "payment", amountAed: 1, entryDate: today() })).statusCode).toBe(403);

    const csv = await req("GET", `/v1/supplier/statement.csv?${range()}`, manager.auth);
    expect(csv.headers["content-disposition"]).toContain("SOA-Sparkle-Partners-LLC");
    expect(csv.body).toContain(anaJob.reference);
    expect(csv.body).toContain("TRF-1");
    expect(csv.body).not.toContain("Shine Co");
    const html = await req("GET", `/v1/supplier/statement.html?${range()}`, manager.auth);
    expect(html.headers["content-type"]).toContain("text/html");
    expect(html.body).toContain("Statement of Account");
  });

  it("gives an admin every supplier, or one chosen supplier", async () => {
    const { admin, sparkle, shine, anaJob, joyJob } = await setup();
    await req("POST", `/v1/admin/suppliers/${shine.id}/rates`, admin.auth, { hourlyRateAed: 20, effectiveFrom: "2020-01-01" });

    const all = (await req("GET", `/v1/supplier/statement?${range()}`, admin.auth)).json();
    expect(all.statements.map((s: { supplier: { name: string } }) => s.supplier.name)).toEqual(["Shine Co", "Sparkle Partners LLC"]);
    // Sparkle has no rate yet: its job is flagged and counts as 0.
    const sp = all.statements.find((s: { supplier: { id: string } }) => s.supplier.id === sparkle.id);
    expect(sp.jobsWithoutRate).toBe(1);
    expect(all.totals.jobs).toBe(2);
    expect(all.totals.closingBalanceAed).toBe(all.statements.reduce((a: number, s: { totals: { closingBalanceAed: number } }) => a + s.totals.closingBalanceAed, 0));

    const one = (await req("GET", `/v1/supplier/statement?supplierId=${shine.id}&${range()}`, admin.auth)).json();
    expect(one.supplier.name).toBe("Shine Co");
    expect(one.lines.map((l: { reference: string }) => l.reference)).toEqual([joyJob.reference]);

    const csv = await req("GET", `/v1/supplier/statement.csv?${range()}`, admin.auth);
    expect(csv.headers["content-disposition"]).toContain("SOA-All-suppliers");
    expect(csv.body).toContain(anaJob.reference);
    expect(csv.body).toContain(joyJob.reference);

    // Rates and entries can be listed and removed.
    const acct = (await req("GET", `/v1/admin/suppliers/${shine.id}/account`, admin.auth)).json();
    expect(acct.rates).toHaveLength(1);
    expect((await req("DELETE", `/v1/admin/suppliers/${shine.id}/rates/${acct.rates[0].id}`, admin.auth)).statusCode).toBe(204);
  });
});
