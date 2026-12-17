import { monitorEventLoopDelay } from "node:perf_hooks";
import type { FastifyInstance, FastifyRequest } from "fastify";

/**
 * Keeps junk traffic from costing the server CPU, and measures how busy the server is.
 *
 * - Vulnerability scanners probing for WordPress, PHP, .env or .git files get an empty 404
 *   before any routing, parsing or database work.
 * - Known scanning tools and bulk crawlers (SEO and AI scrapers) are turned away with 403.
 *   Webhooks are never blocked, and the apps' own requests are unaffected.
 * - When the server is overloaded (the event loop falls behind), map tiles, the most
 *   numerous and least important requests, are shed with 503 so bookings, payments and
 *   live tracking keep working.
 * - Routine requests (map tiles, health checks, dashboard files) and blocked junk are not
 *   written to the request log, which otherwise costs CPU on every request.
 */

/** Paths only scanners ask for: this server has no PHP, WordPress or exposed config files. */
const PROBE =
  /^\/(?:wp-|wordpress|xmlrpc|phpmyadmin|pma\/|myadmin|cgi-bin|\.env|\.git|\.aws|\.ssh|\.vscode|\.ds_store|vendor\/|actuator|server-status|boaform|hnap1|owa\/|autodiscover|solr\/|manager\/html|telescope|_ignition|debug\/|containers\/json)|\.(?:php\d?|asp|aspx|jsp|cgi|env|ini|sql|bak|old|swp|zip|tar|gz|7z|rar|ya?ml|config|log)$/i;

/** Scanning tools and bulk crawlers. Ordinary browsers, the mobile apps and link previews pass. */
const BOT =
  /sqlmap|nikto|nmap|masscan|zgrab|nuclei|wpscan|dirbuster|gobuster|feroxbuster|ffuf|acunetix|nessus|openvas|netsparker|censysinspect|internet-measurement|expanse|l9explore|l9tcpid|odin\.io|gptbot|ccbot|claudebot|anthropic-ai|bytespider|ahrefsbot|semrushbot|mj12bot|dotbot|petalbot|dataforseobot|blexbot|amazonbot|imagesiftbot|seekportbot|zoominfobot|barkrowler/i;

/** Calls from payment, voice and messaging providers: never blocked or shed. */
const WEBHOOK = /^\/v1\/(?:webhooks|livekit\/webhook|whatsapp)/;

/** Requests not worth a log line each: they are many and routine. */
const QUIET = /^\/(?:v1\/tiles\/|health$|ready$|admin\/(?!$)|favicon|robots\.txt$)/;

const path = (url: string) => {
  const q = url.indexOf("?");
  return q === -1 ? url : url.slice(0, q);
};

export const isProbe = (url: string) => PROBE.test(path(url));
export const isBadBot = (userAgent: string | undefined) => Boolean(userAgent && BOT.test(userAgent));

export interface TrafficGuardOptions {
  /** Event-loop delay (p99, ms) above which the server counts as overloaded. */
  overloadLagMs: number;
  /** How often CPU and event-loop delay are sampled. */
  sampleMs?: number;
}

export class TrafficGuard {
  private readonly loop = monitorEventLoopDelay({ resolution: 20 });
  private lastCpu = process.cpuUsage();
  private lastAt = performance.now();
  private readonly timer: NodeJS.Timeout;
  readonly since = new Date();
  readonly counts = { probes: 0, bots: 0, shed: 0 };
  load = { cpuPercent: 0, lagMeanMs: 0, lagP99Ms: 0, overloaded: false };

  constructor(private readonly opts: TrafficGuardOptions) {
    this.loop.enable();
    this.timer = setInterval(() => this.sample(), opts.sampleMs ?? 10_000);
    this.timer.unref();
  }

  /** CPU used by this server process since the last sample (100% = one core), and event-loop delay. */
  sample() {
    const now = performance.now();
    const cpu = process.cpuUsage(this.lastCpu);
    const elapsedMs = Math.max(1, now - this.lastAt);
    this.lastCpu = process.cpuUsage();
    this.lastAt = now;
    const lagMeanMs = this.loop.mean / 1e6;
    const lagP99Ms = this.loop.percentile(99) / 1e6;
    this.loop.reset();
    this.load = {
      cpuPercent: Math.round(((cpu.user + cpu.system) / 1000 / elapsedMs) * 1000) / 10,
      lagMeanMs: Number.isFinite(lagMeanMs) ? Math.round(lagMeanMs) : 0,
      lagP99Ms: Number.isFinite(lagP99Ms) ? Math.round(lagP99Ms) : 0,
      overloaded: Number.isFinite(lagP99Ms) && lagP99Ms > this.opts.overloadLagMs,
    };
  }

  /** Whether this request is routine or junk and needs no log line. */
  quiet(req: FastifyRequest) {
    const p = path(req.url);
    return QUIET.test(p) || PROBE.test(p) || (!WEBHOOK.test(p) && isBadBot(req.headers["user-agent"]));
  }

  /** Registers the guard as the very first hook, so junk is turned away before any other work. */
  register(app: FastifyInstance) {
    app.addHook("onRequest", async (req, reply) => {
      const p = path(req.url);
      if (WEBHOOK.test(p)) return;
      if (PROBE.test(p)) {
        this.counts.probes++;
        return reply.code(404).header("connection", "close").send();
      }
      if (isBadBot(req.headers["user-agent"])) {
        this.counts.bots++;
        return reply.code(403).header("connection", "close").send();
      }
      if (this.load.overloaded && p.startsWith("/v1/tiles/")) {
        this.counts.shed++;
        return reply.code(503).header("retry-after", "5").send();
      }
    });
    app.get("/robots.txt", { schema: { hide: true } }, async (_req, reply) =>
      reply.type("text/plain").header("cache-control", "public, max-age=86400").send("User-agent: *\nAllow: /privacy\nDisallow: /\n"),
    );
    app.addHook("onClose", async () => this.close());
  }

  stats() {
    return { since: this.since.toISOString(), blocked: { ...this.counts }, load: { ...this.load, overloadLagMs: this.opts.overloadLagMs } };
  }

  close() {
    clearInterval(this.timer);
    this.loop.disable();
  }
}
