import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isBadBot, isProbe } from "../src/lib/traffic-guard.js";
import { createTestApp, resetDb, signInAs, type TestContext } from "./helpers.js";

let t: TestContext;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(() => t.app.close());
beforeEach(resetDb);

describe("traffic guard", () => {
  it("recognises scanner probes and bulk crawlers, not real traffic", () => {
    for (const p of ["/.env", "/.git/config", "/wp-login.php", "/wp-admin/", "/index.php?x=1", "/phpmyadmin/", "/backup.sql", "/config.yml", "/cgi-bin/luci", "/vendor/phpunit/x"]) expect(isProbe(p), p).toBe(true);
    for (const p of ["/admin/", "/admin/app.js", "/admin/styles.css", "/v1/bookings", "/privacy", "/v1/tiles/12/2600/1750.png", "/v1/webhooks/ziina", "/health"]) expect(isProbe(p), p).toBe(false);
    for (const ua of ["sqlmap/1.7", "Mozilla/5.0 (compatible; AhrefsBot/7.0)", "Mozilla/5.0 (compatible; GPTBot/1.0)", "Nuclei - Open-source project"]) expect(isBadBot(ua), ua).toBe(true);
    for (const ua of [undefined, "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", "okhttp/4.12.0", "Xtreme/1.2.0 CFNetwork/1568 Darwin/24.0.0", "facebookexternalhit/1.1", "Googlebot/2.1"]) expect(isBadBot(ua), String(ua)).toBe(false);
  });

  it("turns scanners and crawlers away before routing, but never webhooks", async () => {
    expect((await t.app.inject({ url: "/.env" })).statusCode).toBe(404);
    expect((await t.app.inject({ url: "/wp-login.php" })).body).toBe("");
    expect((await t.app.inject({ url: "/v1/catalog/services", headers: { "user-agent": "Mozilla/5.0 (compatible; SemrushBot/7)" } })).statusCode).toBe(403);
    expect((await t.app.inject({ url: "/v1/catalog/services", headers: { "user-agent": "okhttp/4.12.0" } })).statusCode).toBe(200);
    // A webhook is still processed (here rejected for its signature, not for the user agent).
    const hook = await t.app.inject({ method: "POST", url: "/v1/webhooks/ziina", headers: { "user-agent": "sqlmap" }, payload: {} });
    expect(hook.statusCode).not.toBe(403);
    expect((await t.app.inject({ url: "/robots.txt" })).body).toContain("Disallow: /");
  });

  it("sheds map tiles only when the server is overloaded, and reports load to admins", async () => {
    // Stop the live sampler so it can't overwrite the state set here.
    t.app.traffic.close();
    t.app.traffic.load = { ...t.app.traffic.load, overloaded: true };
    expect((await t.app.inject({ url: "/v1/tiles/12/2600/1750.png" })).statusCode).toBe(503);
    expect((await t.app.inject({ url: "/v1/catalog/services" })).statusCode).toBe(200);
    t.app.traffic.load = { ...t.app.traffic.load, overloaded: false };

    const admin = await signInAs(t, "admin");
    const stats = (await t.app.inject({ url: "/v1/admin/traffic", headers: admin.auth })).json();
    expect(stats.blocked).toMatchObject({ probes: 2, bots: 1, shed: 1 });
    expect(stats.load).toHaveProperty("cpuPercent");
    expect(stats.realtimeConnections).toBe(0);
    t.app.traffic.sample();
    expect(t.app.traffic.load.cpuPercent).toBeGreaterThanOrEqual(0);
  });
});
