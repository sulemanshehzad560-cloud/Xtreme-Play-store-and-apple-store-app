/**
 * Small, dependency-free building blocks that keep the API fast when something outside it is slow or down:
 * - CircuitBreaker: after repeated failures of an outside service (Expo, WhatsApp, Ziina, map tiles) stop calling it
 *   for a while and fail instantly, instead of making every request wait for its timeout.
 * - JobQueue: slow side work (push notifications) waits in line in the background, with retries, so the user's
 *   request answers straight away.
 * - TtlCache: hot, read-heavy answers kept in memory for a few seconds.
 */

export class CircuitOpenError extends Error {
  readonly code = "CIRCUIT_OPEN";
  constructor(readonly service: string) {
    super(`${service} is temporarily unavailable`);
  }
}

type BreakerState = "closed" | "open" | "half-open";

export interface BreakerOptions {
  /** Consecutive failures that open the circuit. */
  failureThreshold?: number;
  /** How long the circuit stays open before one trial call is allowed. */
  openMs?: number;
  /** Clock, for tests. */
  now?: () => number;
}

export class CircuitBreaker {
  private state: BreakerState = "closed";
  private failures = 0;
  private openedAt = 0;
  private trial = false;
  private totals = { calls: 0, failures: 0, rejected: 0 };
  private lastError: string | null = null;
  private readonly threshold: number;
  private readonly openMs: number;
  private readonly now: () => number;

  constructor(
    readonly name: string,
    opts: BreakerOptions = {},
  ) {
    this.threshold = opts.failureThreshold ?? 5;
    this.openMs = opts.openMs ?? 30_000;
    this.now = opts.now ?? Date.now;
  }

  get status(): BreakerState {
    if (this.state === "open" && this.now() - this.openedAt >= this.openMs) return "half-open";
    return this.state;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const s = this.status;
    if (s === "open" || (s === "half-open" && this.trial)) {
      this.totals.rejected++;
      throw new CircuitOpenError(this.name);
    }
    if (s === "half-open") this.trial = true;
    this.totals.calls++;
    try {
      const out = await fn();
      this.state = "closed";
      this.failures = 0;
      this.trial = false;
      return out;
    } catch (err) {
      this.totals.failures++;
      this.lastError = err instanceof Error ? err.message.slice(0, 200) : String(err);
      this.failures++;
      this.trial = false;
      if (s === "half-open" || this.failures >= this.threshold) {
        this.state = "open";
        this.openedAt = this.now();
      }
      throw err;
    }
  }

  stats() {
    return { name: this.name, state: this.status, consecutiveFailures: this.failures, ...this.totals, lastError: this.lastError };
  }
}

/** One breaker per outside service, shared by every caller in this process. */
const registry = new Map<string, CircuitBreaker>();

export function breaker(name: string, opts?: BreakerOptions): CircuitBreaker {
  let b = registry.get(name);
  if (!b) {
    b = new CircuitBreaker(name, opts);
    registry.set(name, b);
  }
  return b;
}

export function breakerStats() {
  return [...registry.values()].map((b) => b.stats());
}

/** Forget all breakers (tests). */
export function resetBreakers() {
  registry.clear();
}

export interface JobQueueOptions {
  concurrency?: number;
  retries?: number;
  /** First retry delay; doubles each attempt. */
  backoffMs?: number;
  /** Most jobs kept waiting; beyond this the oldest is dropped (protects memory under a flood). */
  maxWaiting?: number;
  /** Run each job immediately in the caller (tests, scripts). */
  inline?: boolean;
  onError?: (err: unknown, name: string) => void;
}

interface Job {
  name: string;
  run: () => Promise<void>;
  attempt: number;
}

export class JobQueue {
  private waiting: Job[] = [];
  private active = 0;
  private idle: (() => void)[] = [];
  private totals = { done: 0, failed: 0, retried: 0, dropped: 0 };
  private readonly o: Required<Omit<JobQueueOptions, "onError">> & Pick<JobQueueOptions, "onError">;

  constructor(opts: JobQueueOptions = {}) {
    this.o = {
      concurrency: opts.concurrency ?? 4,
      retries: opts.retries ?? 3,
      backoffMs: opts.backoffMs ?? 2_000,
      maxWaiting: opts.maxWaiting ?? 5_000,
      inline: opts.inline ?? false,
      onError: opts.onError,
    };
  }

  /** Queue work; returns at once (inline mode: after the work has run). Never throws. */
  async add(name: string, run: () => Promise<void>): Promise<void> {
    if (this.o.inline) {
      await run().then(
        () => void this.totals.done++,
        (err) => {
          this.totals.failed++;
          this.o.onError?.(err, name);
        },
      );
      return;
    }
    if (this.waiting.length >= this.o.maxWaiting) {
      this.waiting.shift();
      this.totals.dropped++;
    }
    this.waiting.push({ name, run, attempt: 0 });
    this.pump();
  }

  private pump() {
    while (this.active < this.o.concurrency && this.waiting.length) {
      const job = this.waiting.shift()!;
      this.active++;
      void job
        .run()
        .then(
          () => void this.totals.done++,
          (err) => {
            if (job.attempt < this.o.retries && !(err instanceof CircuitOpenError && job.attempt > 0)) {
              this.totals.retried++;
              job.attempt++;
              const t = setTimeout(() => {
                this.waiting.push(job);
                this.pump();
              }, this.o.backoffMs * 2 ** (job.attempt - 1));
              t.unref();
            } else {
              this.totals.failed++;
              this.o.onError?.(err, job.name);
            }
          },
        )
        .finally(() => {
          this.active--;
          if (this.active === 0 && this.waiting.length === 0) this.idle.splice(0).forEach((f) => f());
          this.pump();
        });
    }
  }

  /** Wait until running and waiting work is finished (graceful shutdown), at most `timeoutMs`. */
  drain(timeoutMs = 10_000): Promise<void> {
    if (this.active === 0 && this.waiting.length === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(resolve, timeoutMs);
      t.unref();
      this.idle.push(() => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  stats() {
    return { waiting: this.waiting.length, running: this.active, ...this.totals };
  }
}

export class TtlCache<T> {
  private entries = new Map<string, { value: T; expires: number }>();
  private inflight = new Map<string, Promise<T>>();
  private hits = 0;
  private misses = 0;

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 500,
  ) {}

  /** Cached value, or compute it once (concurrent callers share the same computation). */
  async get(key: string, compute: () => Promise<T>): Promise<T> {
    const e = this.entries.get(key);
    if (e && e.expires > Date.now()) {
      this.hits++;
      return e.value;
    }
    const pending = this.inflight.get(key);
    if (pending) return pending;
    this.misses++;
    const p = compute()
      .then((value) => {
        this.entries.set(key, { value, expires: Date.now() + this.ttlMs });
        if (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
        return value;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  clear() {
    this.entries.clear();
  }

  stats() {
    return { entries: this.entries.size, hits: this.hits, misses: this.misses };
  }
}
