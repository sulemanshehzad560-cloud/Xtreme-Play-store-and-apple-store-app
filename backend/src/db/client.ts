import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.js";

export type Database = NodePgDatabase<typeof schema>;

export function createDb(url: string, max = 10, opts: { statementTimeoutMs?: number } = {}): { db: Database; pool: pg.Pool } {
  const pool = new pg.Pool({
    connectionString: url,
    max,
    // Fail fast instead of hanging when the database is unreachable or every connection is busy.
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    keepAlive: true,
    // Enforced by the driver, not sent to the server: poolers such as Neon's reject startup options
    // like statement_timeout ("unsupported startup parameter"), which would fail every query.
    ...(opts.statementTimeoutMs ? { query_timeout: opts.statementTimeoutMs } : {}),
  });
  // An idle connection dropped by the server (restart, failover) emits here; without a listener Node would crash.
  pool.on("error", (err) => console.error("database connection lost (pool will reconnect):", err.message));
  return { db: drizzle(pool, { schema }), pool };
}
