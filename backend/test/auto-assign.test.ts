import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bookingAssignments, bookings } from "../src/db/schema.js";
import { bookPaid, createTestApp, resetDb, signInAs, signInPhone, slot, type TestContext } from "./helpers.js";

let t: TestContext;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(() => t.app.close());
beforeEach(resetDb);

const at = (days: number, hourUtc: number) => {
  const d = new Date(slot(days));
  d.setUTCHours(hourUtc, 0, 0, 0);
  return d.toISOString();
};
const teamOf = async (bookingId: string) =>
  (await t.c.db.select().from(bookingAssignments).where(eq(bookingAssignments.bookingId, bookingId))).map((a) => a.staffId).sort();
const statusOf = async (bookingId: string) => (await t.c.db.select().from(bookings).where(eq(bookings.id, bookingId)))[0]!.status;

async function setup(staffCount: number) {
  const admin = await signInAs(t, "admin");
  const staff = [];
  for (let i = 0; i < staffCount; i++) staff.push(await signInAs(t, "staff", `Cleaner ${i + 1}`));
  const customer = await signInPhone(t, "+971501230001", "Sara");
  const setMode = (mode: "auto" | "manual") => t.app.inject({ method: "PATCH", url: "/v1/admin/dispatch", headers: admin.auth, payload: { mode } });
  return { admin, staff, customer, setMode };
}

describe("automatic assignment", () => {
  it("is manual when switched off: paid jobs wait for the office", async () => {
    const { admin, customer } = await setup(2);
    expect((await t.app.inject({ method: "GET", url: "/v1/admin/dispatch", headers: admin.auth })).json().mode).toBe("manual");
    const b = await bookPaid(t, customer.auth);
    expect(await statusOf(b.id)).toBe("confirmed");
    expect(await teamOf(b.id)).toEqual([]);
  });

  it("shares paid jobs out evenly among staff who are free", async () => {
    const { customer, staff, setMode } = await setup(4);
    expect((await setMode("auto")).statusCode).toBe(200);

    // A 2-bedroom regular clean takes a team of two.
    const morning = await bookPaid(t, customer.auth, { scheduledAt: at(2, 5) });
    const teamA = await teamOf(morning.id);
    expect(await statusOf(morning.id)).toBe("assigned");
    expect(teamA).toHaveLength(2);

    // Later the same day: the two who haven't worked yet get it.
    const afternoon = await bookPaid(t, customer.auth, { scheduledAt: at(2, 10) });
    const teamB = await teamOf(afternoon.id);
    expect(teamB).toHaveLength(2);
    expect(teamB.some((id) => teamA.includes(id))).toBe(false);
    expect([...teamA, ...teamB].sort()).toEqual(staff.map((s) => s.user.id).sort());

    // Same time as the morning job: only staff not already booked then.
    const clash = await bookPaid(t, customer.auth, { scheduledAt: at(2, 5) });
    const teamC = await teamOf(clash.id);
    expect(teamC.some((id) => teamA.includes(id))).toBe(false);
  });

  it("leaves a job for the office when nobody is free", async () => {
    const { customer, setMode } = await setup(2);
    await setMode("auto");
    const first = await bookPaid(t, customer.auth, { scheduledAt: at(3, 6) });
    expect(await teamOf(first.id)).toHaveLength(2);
    const second = await bookPaid(t, customer.auth, { scheduledAt: at(3, 6) });
    expect(await statusOf(second.id)).toBe("confirmed");
    expect(await teamOf(second.id)).toEqual([]);
  });

  it("assigns the jobs already waiting when switched to auto", async () => {
    const { customer, setMode } = await setup(2);
    const b = await bookPaid(t, customer.auth, { scheduledAt: at(2, 7) });
    expect(await statusOf(b.id)).toBe("confirmed");
    const res = await setMode("auto");
    expect(res.json().assigned.map((a: { bookingId: string }) => a.bookingId)).toEqual([b.id]);
    expect(await statusOf(b.id)).toBe("assigned");
    // Staff or customers can't flip it.
    const staffer = await signInAs(t, "staff", "Someone");
    expect((await t.app.inject({ method: "PATCH", url: "/v1/admin/dispatch", headers: staffer.auth, payload: { mode: "manual" } })).statusCode).toBe(403);
  });
});
