import type { FastifyBaseLogger } from "fastify";
import { and, inArray, lt, or, isNotNull } from "drizzle-orm";
import type { Container } from "./container.js";
import { locationPings, otpChallenges, payments, refreshTokens } from "./db/schema.js";

/**
 * Housekeeping, run every hour: drops location history past its retention period
 * (privacy), expired codes and sessions, and re-checks payments stuck as pending in
 * case a webhook was missed.
 */
export async function runMaintenance(c: Container, log: FastifyBaseLogger) {
  const now = Date.now();
  const pings = await c.db
    .delete(locationPings)
    .where(lt(locationPings.recordedAt, new Date(now - c.env.LOCATION_HISTORY_RETENTION_DAYS * 86_400_000)))
    .returning({ id: locationPings.id });
  await c.db.delete(otpChallenges).where(lt(otpChallenges.createdAt, new Date(now - 86_400_000)));
  await c.db
    .delete(refreshTokens)
    .where(
      or(
        lt(refreshTokens.expiresAt, new Date(now - 7 * 86_400_000)),
        and(isNotNull(refreshTokens.revokedAt), lt(refreshTokens.revokedAt!, new Date(now - 7 * 86_400_000))),
      ),
    );

  const stuck = await c.db
    .select()
    .from(payments)
    .where(and(inArray(payments.status, ["pending", "authorised"]), lt(payments.updatedAt, new Date(now - 15 * 60_000)), isNotNull(payments.providerRef)))
    .limit(100);
  for (const p of stuck) {
    await c.payments.reconcile(p).catch((err) => log.warn({ err, paymentId: p.id }, "payment re-check failed"));
  }
  log.info({ prunedPings: pings.length, recheckedPayments: stuck.length }, "maintenance done");
}

/** Lock ids for scheduled work (any fixed numbers, one per job). */
const LOCKS = { maintenance: 7_401_001, offers: 7_401_002, lateness: 7_401_003 } as const;

/**
 * Runs `fn` only if no other server is running the same job right now (Postgres advisory lock).
 * With several API servers behind the load balancer, each scheduled job still runs once, so
 * nobody gets the same offer or late-start alert twice.
 */
export async function runOnce(c: Pick<Container, "pool">, lock: number, fn: () => Promise<unknown>): Promise<boolean> {
  const client = await c.pool.connect();
  try {
    const { rows } = await client.query<{ ok: boolean }>("select pg_try_advisory_lock($1) as ok", [lock]);
    if (!rows[0]?.ok) return false;
    try {
      await fn();
    } finally {
      await client.query("select pg_advisory_unlock($1)", [lock]);
    }
    return true;
  } finally {
    client.release();
  }
}

export function scheduleMaintenance(c: Container, log: FastifyBaseLogger): () => void {
  const every = (ms: number, lock: number, what: string, fn: () => Promise<unknown>) => {
    const t = setInterval(() => void runOnce(c, lock, fn).catch((err) => log.error({ err }, `${what} failed`)), ms);
    t.unref();
    return t;
  };
  const timer = every(3_600_000, LOCKS.maintenance, "maintenance", () => runMaintenance(c, log));
  // Scheduled seasonal offers are announced within a few minutes of going live.
  const offers = every(5 * 60_000, LOCKS.offers, "offer announcement", () => c.promotions.announceDue());
  // Jobs past their start window: the office and the team are told within a minute.
  const late = every(60_000, LOCKS.lateness, "start-window check", () => c.punctuality.alertOverdue());
  return () => {
    clearInterval(timer);
    clearInterval(offers);
    clearInterval(late);
  };
}
