import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/client.js";

describe("database connection settings", () => {
  it("sends no startup options, so connection poolers like Neon accept the connection", async () => {
    const { pool } = createDb("postgres://u:p@localhost:5432/x", 2, { statementTimeoutMs: 30_000 });
    const o = pool.options as unknown as Record<string, unknown>;
    expect(o.options).toBeUndefined();
    expect(o.statement_timeout).toBeUndefined();
    expect(o.query_timeout).toBe(30_000);
    await pool.end();
  });
});
