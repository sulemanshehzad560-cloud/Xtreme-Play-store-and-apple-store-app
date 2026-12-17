import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bookings, payments } from "../src/db/schema.js";
import { book, bookPaid, createTestApp, resetDb, signInAs, signInPhone, type TestContext } from "./helpers.js";

let t: TestContext;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(() => t.app.close());
beforeEach(resetDb);

const startPay = async (auth: Record<string, string>, bookingId: string) => {
  const res = await t.app.inject({ method: "POST", url: `/v1/bookings/${bookingId}/payments`, headers: auth, payload: { method: "card" } });
  expect(res.statusCode, res.body).toBe(201);
  return { id: (res.json() as { paymentId: string }).paymentId };
};

describe("deleting payment attempts", () => {
  it("lets the office delete an attempt where no money was taken, and the booking goes back to unpaid", async () => {
    const me = await signInPhone(t);
    const admin = await signInAs(t, "admin");
    const b = await book(t, me.auth);
    const attempt = await startPay(me.auth, b.id);
    expect((await t.c.db.select().from(bookings).where(eq(bookings.id, b.id)))[0]!.paymentStatus).toBe("pending");

    // Customers and staff can't.
    expect((await t.app.inject({ method: "DELETE", url: `/v1/admin/payments/${attempt.id}`, headers: me.auth })).statusCode).toBe(403);

    const res = await t.app.inject({ method: "DELETE", url: `/v1/admin/payments/${attempt.id}`, headers: admin.auth });
    expect(res.statusCode, res.body).toBe(200);
    expect(await t.c.db.select().from(payments)).toEqual([]);
    expect((await t.c.db.select().from(bookings).where(eq(bookings.id, b.id)))[0]!.paymentStatus).toBe("unpaid");
    expect((await t.app.inject({ method: "GET", url: "/v1/admin/audit?limit=5", headers: admin.auth })).body).toContain("payment.deleted");
  });

  it("never deletes a payment that took money, even one paid moments before on Ziina", async () => {
    const me = await signInPhone(t);
    const admin = await signInAs(t, "admin");
    const paid = await bookPaid(t, me.auth);
    const [captured] = await t.c.db.select().from(payments).where(eq(payments.bookingId, paid.id));
    const del = await t.app.inject({ method: "DELETE", url: `/v1/admin/payments/${captured!.id}`, headers: admin.auth });
    expect(del.statusCode).toBe(409);

    // Still "pending" here, but the customer just paid on Ziina: checked first, so it stays.
    const b = await book(t, me.auth);
    const attempt = await startPay(me.auth, b.id);
    const [row] = await t.c.db.select().from(payments).where(eq(payments.id, attempt.id));
    t.ziina.succeed(row!.providerRef!);
    expect((await t.app.inject({ method: "DELETE", url: `/v1/admin/payments/${attempt.id}`, headers: admin.auth })).statusCode).toBe(409);
    expect(await t.c.db.select().from(payments)).toHaveLength(2);
  });

  it("clears every unpaid attempt at once, keeping paid ones and checkouts from the last hour", async () => {
    const me = await signInPhone(t);
    const admin = await signInAs(t, "admin");
    await bookPaid(t, me.auth);
    const old = await startPay(me.auth, (await book(t, me.auth)).id);
    await t.c.db.update(payments).set({ createdAt: new Date(Date.now() - 2 * 3600e3) }).where(eq(payments.id, old.id));
    const failed = await startPay(me.auth, (await book(t, me.auth)).id);
    await t.c.db.update(payments).set({ status: "failed" }).where(eq(payments.id, failed.id));
    const fresh = await startPay(me.auth, (await book(t, me.auth)).id);

    const res = await t.app.inject({ method: "POST", url: "/v1/admin/payments/clear-attempts", headers: admin.auth, payload: {} });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ deleted: 2, kept: 1 });
    const left = await t.c.db.select({ id: payments.id, status: payments.status }).from(payments);
    expect(left.map((p) => p.status).sort()).toEqual(["captured", "pending"]);
    expect(left.some((p) => p.id === fresh.id)).toBe(true);
  });
});
