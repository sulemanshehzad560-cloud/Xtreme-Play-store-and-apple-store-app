import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { book, createTestApp, resetDb, signInAs, signInPhone, ziinaHook, type TestContext } from "./helpers.js";

let t: TestContext;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(() => t.app.close());
beforeEach(resetDb);

type Auth = Record<string, string>;
const req = (method: "GET" | "POST" | "DELETE", url: string, auth: Auth, payload?: unknown) =>
  t.app.inject({ method, url, headers: auth, ...(payload ? { payload: payload as object } : {}) });

/** A cash booking (AED 150: AED 30 deposit online, AED 120 cash) done by `staff`, who collects the cash. */
async function cashJob(admin: { auth: Auth }, staff: { auth: Auth; user: { id: string } }) {
  const me = await signInPhone(t, undefined, "Sara");
  await t.app.inject({ method: "PATCH", url: "/v1/me", headers: me.auth, payload: { email: "sara@example.com" } });
  const b = await book(t, me.auth);
  expect((await req("POST", `/v1/bookings/${b.id}/payments`, me.auth, { method: "cash" })).statusCode).toBe(201);
  const intent = [...t.ziina.intents.keys()].at(-1)!;
  t.ziina.succeed(intent);
  await ziinaHook(t, intent);
  await req("POST", `/v1/admin/bookings/${b.id}/assign`, admin.auth, { staffIds: [staff.user.id] });
  for (const status of ["en_route", "arrived", "in_progress", "completed"]) await req("POST", `/v1/staff/jobs/${b.id}/status`, staff.auth, { status });
  expect((await req("POST", `/v1/bookings/${b.id}/cash-collected`, staff.auth)).statusCode).toBe(200);
  return b;
}

describe("cash staff hold for Xtreme", () => {
  it("shows cash collected in the staff member's account until the office records the handover", async () => {
    const admin = await signInAs(t, "admin");
    const maria = await signInAs(t, "staff", "Maria");
    const joy = await signInAs(t, "staff", "Joy");
    const b1 = await cashJob(admin, maria);
    await cashJob(admin, maria);

    const mine = (await req("GET", "/v1/staff/me/account", maria.auth)).json();
    expect(mine).toMatchObject({ collectedAed: 240, handedOverAed: 0, heldAed: 240, jobs: { completed: 2, completedThisMonth: 2 } });
    expect(mine.entries[0]).toMatchObject({ type: "collected", amountAed: 120 });
    expect(mine.entries.map((e: { reference: string }) => e.reference)).toContain(b1.reference);
    // Others don't see it, and hold nothing.
    expect((await req("GET", "/v1/staff/me/account", joy.auth)).json()).toMatchObject({ heldAed: 0, entries: [] });
    expect((await req("GET", "/v1/admin/cash", maria.auth)).statusCode).toBe(403);

    const office = (await req("GET", "/v1/admin/cash", admin.auth)).json();
    expect(office).toMatchObject({ totalHeldAed: 240, staff: [{ name: "Maria", heldAed: 240 }] });

    // Handing over more than held is refused; part and then the rest is fine.
    expect((await req("POST", `/v1/admin/staff/${maria.user.id}/cash-handovers`, admin.auth, { amountAed: 300 })).statusCode).toBe(400);
    const after = (await req("POST", `/v1/admin/staff/${maria.user.id}/cash-handovers`, admin.auth, { amountAed: 200, note: "Office safe" })).json();
    expect(after).toMatchObject({ handedOverAed: 200, heldAed: 40 });
    expect(after.entries[0]).toMatchObject({ type: "handover", amountAed: 200, note: "Office safe" });

    // A mistaken handover can be removed.
    const undone = (await req("DELETE", `/v1/admin/cash-handovers/${after.entries[0].id}`, admin.auth)).json();
    expect(undone.heldAed).toBe(240);
    await req("POST", `/v1/admin/staff/${maria.user.id}/cash-handovers`, admin.auth, { amountAed: 240 });
    expect((await req("GET", "/v1/admin/cash", admin.auth)).json()).toMatchObject({ totalHeldAed: 0 });
  });

  it("cash the office records itself isn't held by any staff member", async () => {
    const admin = await signInAs(t, "admin");
    const maria = await signInAs(t, "staff", "Maria");
    const me = await signInPhone(t, undefined, "Sara");
    await t.app.inject({ method: "PATCH", url: "/v1/me", headers: me.auth, payload: { email: "sara@example.com" } });
    const b = await book(t, me.auth);
    await req("POST", `/v1/bookings/${b.id}/payments`, me.auth, { method: "cash" });
    const intent = [...t.ziina.intents.keys()].at(-1)!;
    t.ziina.succeed(intent);
    await ziinaHook(t, intent);
    await req("POST", `/v1/admin/bookings/${b.id}/assign`, admin.auth, { staffIds: [maria.user.id] });
    expect((await req("POST", `/v1/bookings/${b.id}/cash-collected`, admin.auth)).statusCode).toBe(200);
    expect((await req("GET", "/v1/staff/me/account", maria.auth)).json().heldAed).toBe(0);
    expect((await req("GET", "/v1/admin/cash", admin.auth)).json()).toEqual({ totalHeldAed: 0, staff: [] });
  });
});
