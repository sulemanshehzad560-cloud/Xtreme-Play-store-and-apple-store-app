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
