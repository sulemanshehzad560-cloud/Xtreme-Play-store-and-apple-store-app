import { buildApp } from "./app.js";
import { loadEnv } from "./config/env.js";
import { ensureFirstAdmin } from "./db/bootstrap.js";
import { runMigrations } from "./db/migrate.js";
import { scheduleMaintenance } from "./maintenance.js";

const env = loadEnv();
if (process.env.MIGRATE_ON_START !== "false") await runMigrations(env.DATABASE_URL);
// Hosts without a shell (e.g. Render free plan) get their first admin from ADMIN_PHONE here.
console.log(await ensureFirstAdmin(env));

const app = await buildApp(env);
const stopMaintenance = scheduleMaintenance(app.container, app.log);

await app.listen({ port: env.PORT, host: env.HOST });

// Failover-friendly shutdown: Render sends SIGTERM when it replaces this server. Stop taking work, let queued
// notifications finish, close connections, and never hang longer than 15 s.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    app.log.info({ signal }, "shutting down");
    setTimeout(() => process.exit(1), 15_000).unref();
    stopMaintenance();
    await app.container.notifications.queue.drain(8_000);
    await app.close();
    await app.container.pool.end().catch(() => undefined);
    process.exit(0);
  });
}

// A stray rejected promise is logged, not allowed to take the whole server down.
process.on("unhandledRejection", (err) => app.log.error({ err }, "unhandled promise rejection"));
