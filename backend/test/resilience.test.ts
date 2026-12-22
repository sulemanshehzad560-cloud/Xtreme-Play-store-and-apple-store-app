import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CircuitBreaker, CircuitOpenError, JobQueue, TtlCache, resetBreakers } from "../src/lib/resilience.js";
import { runOnce } from "../src/maintenance.js";
import Fastify from "fastify";
import { registerErrorHandler } from "../src/plugins/errors.js";
import { createTestApp, resetDb, signInAs, type TestContext } from "./helpers.js";

let t: TestContext;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(() => t.app.close());
beforeEach(async () => {
  await resetDb();
  resetBreakers();
});

const fail = () => Promise.reject(new Error("down"));

describe("circuit breaker", () => {
  it("opens after repeated failures, fails fast while open, then recovers after one good trial call", async () => {
    let now = 0;
    const b = new CircuitBreaker("Test service", { failureThreshold: 3, openMs: 1000, now: () => now });
    for (let i = 0; i < 3; i++) await expect(b.run(fail)).rejects.toThrow("down");
    expect(b.status).toBe("open");

    let called = false;
    await expect(b.run(async () => (called = true))).rejects.toBeInstanceOf(CircuitOpenError);
    expect(called).toBe(false); // the outside service was not even called

    now = 1000;
    expect(b.status).toBe("half-open");
    await expect(b.run(async () => "ok")).resolves.toBe("ok");
    expect(b.status).toBe("closed");
    expect(b.stats()).toMatchObject({ calls: 4, failures: 3, rejected: 1 });
  });

  it("re-opens at once if the trial call fails", async () => {
    let now = 0;
    const b = new CircuitBreaker("Test service", { failureThreshold: 2, openMs: 500, now: () => now });
    await b.run(fail).catch(() => undefined);
    await b.run(fail).catch(() => undefined);
    now = 500;
    await expect(b.run(fail)).rejects.toThrow("down");
    expect(b.status).toBe("open");
  });
});

describe("background queue", () => {
  it("retries failed work with backoff and reports what happened", async () => {
    const q = new JobQueue({ retries: 2, backoffMs: 5 });
    let attempts = 0;
    await q.add("flaky", async () => {
      attempts++;
      if (attempts < 3) throw new Error("try again");
    });
    await new Promise((r) => setTimeout(r, 60));
    await q.drain(1000);
    expect(attempts).toBe(3);
    expect(q.stats()).toMatchObject({ done: 1, retried: 2, failed: 0, waiting: 0, running: 0 });
  });

  it("gives up after the last retry without throwing to the caller", async () => {
    const errors: string[] = [];
    const q = new JobQueue({ retries: 1, backoffMs: 5, onError: (_e, name) => errors.push(name) });
    await q.add("always-fails", fail);
    await new Promise((r) => setTimeout(r, 40));
    expect(errors).toEqual(["always-fails"]);
    expect(q.stats().failed).toBe(1);
  });
});

describe("cache", () => {
  it("computes once for concurrent callers and serves repeats from memory", async () => {
    const cache = new TtlCache<number>(10_000);
    let computed = 0;
    const compute = async () => {
      computed++;
      await new Promise((r) => setTimeout(r, 10));
      return 42;
    };
    const values = await Promise.all([cache.get("k", compute), cache.get("k", compute), cache.get("k", compute)]);
    expect(values).toEqual([42, 42, 42]);
    expect(await cache.get("k", compute)).toBe(42);
    expect(computed).toBe(1);
  });
});

describe("scheduled jobs across several servers", () => {
  it("runs a job on only one server at a time", async () => {
    let running = 0;
    let maxRunning = 0;
    const job = async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((r) => setTimeout(r, 50));
      running--;
    };
    // Two "servers" fire the same job at the same moment.
    const ran = await Promise.all([runOnce(t.app.container, 9_900_001, job), runOnce(t.app.container, 9_900_001, job)]);
    expect(ran.filter(Boolean)).toHaveLength(1);
    expect(maxRunning).toBe(1);
    // Once finished, the lock is free again.
    expect(await runOnce(t.app.container, 9_900_001, job)).toBe(true);
  });
});

describe("outside service outage", () => {
  it("answers 503 'try again' instead of a generic error when a service is paused", async () => {
    const mini = Fastify();
    registerErrorHandler(mini);
    mini.get("/pay", async () => {
      throw new CircuitOpenError("Ziina payments");
    });
    const res = await mini.inject({ url: "/pay" });
    await mini.close();
    expect(res.statusCode).toBe(503);
    expect(res.headers["retry-after"]).toBe("30");
    expect(res.json().error.message).toContain("Ziina payments is busy");
  });

  it("shows outside services, queue, cache and database health to admins", async () => {
    await t.app.inject({ url: "/v1/catalog/stats" });
    await t.app.inject({ url: "/v1/catalog/stats" });
    const admin = await signInAs(t, "admin");
    const stats = (await t.app.inject({ url: "/v1/admin/traffic", headers: admin.auth })).json();
    expect(stats.circuitBreakers).toBeInstanceOf(Array);
    expect(stats.backgroundQueue).toMatchObject({ waiting: 0 });
    expect(stats.cache.hits).toBeGreaterThanOrEqual(1);
    expect(stats.database.connections).toBeGreaterThan(0);
    expect(stats.sharedRateLimits).toBe(false);
  });
});
