import type { RedisClient } from "./redisCluster.js";
import { registerScript } from "./limiters/registerScript.js";
import { overridesActive } from "./metrics.js";

// Temporary per-client overrides: "give acme 10x its limit for 24 hours
// while they backfill", or "block this scraper for an hour". The two
// support-ticket answers a config file cannot give without a deploy, and a
// config edit made for one incident tends to stay forever.
//
// Every override has an expiry, so none can be forgotten in place. They live
// in one Redis hash (one key, so it is one slot on a Redis Cluster), shared
// by every replica, and survive restarts and config reloads.
//
// Hot path cost: zero Redis calls. Each replica keeps the active overrides
// in memory and the request path does one Map lookup. Replicas learn about a
// change through Redis pub/sub (milliseconds), plus a slow reconcile read
// (default every 30 s) that catches anything a dropped subscriber connection
// missed. Polling alone was rejected: a 2 s poll is about 1.3 million
// commands a month per replica, more than double the Upstash free tier's
// 500K (COMPANY.md, Cost).

export const OVERRIDES_KEY = "gw:overrides";
export const MAX_OVERRIDE_LIMIT = 1_000_000;
/** Sliding-window logs store one entry per request: 10,000 is about 1.45 MB for that client (COMPANY.md). */
export const MAX_SLIDING_WINDOW_OVERRIDE = 10_000;
export const MIN_DURATION_SECONDS = 60;
export const MAX_DURATION_SECONDS = 30 * 24 * 3600;
export const MAX_WINDOW_SECONDS = 7 * 24 * 3600;
export const MAX_REASON_LENGTH = 200;

declare module "ioredis" {
  interface RedisCommander<Context> {
    overrideWrite(key: string, mode: string, field: string, value: string, now: string): Promise<number>;
  }
}

export interface Override {
  route: string;
  tier: string;
  /** Client identity as the limiter keys it ("ip:...", "key:<sha256>", "jwt:...", "hdr:..."). */
  client: string;
  /** Requests per window. 0 blocks the client for the override's lifetime. */
  limit: number;
  windowSeconds: number;
  /** Epoch ms. */
  expiresAt: number;
  createdAt: number;
  reason: string;
  /** Instance id of the replica whose console set it, for the audit trail. */
  setBy: string;
}

/** The field name, which is exactly the key the rate limiter uses for this client on this route. */
export function overrideField(o: Pick<Override, "route" | "tier" | "client">): string {
  return `${o.route}:${o.tier}:${o.client}`;
}

/** Parses one stored entry, or undefined when it is malformed or expired. */
export function parseOverride(field: string, raw: string, now: number): Override | undefined {
  // Route ids and tier names cannot contain ":" (config.ts), so the first two
  // colons split the field; the client keeps any colons of its own.
  const first = field.indexOf(":");
  const second = first < 0 ? -1 : field.indexOf(":", first + 1);
  if (first <= 0 || second <= first + 1 || second === field.length - 1) return undefined;
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const { limit, windowSeconds, expiresAt, createdAt, reason, setBy } = value;
  if (
    !Number.isInteger(limit) || (limit as number) < 0 || (limit as number) > MAX_OVERRIDE_LIMIT ||
    !Number.isInteger(windowSeconds) || (windowSeconds as number) < 1 ||
    typeof expiresAt !== "number" || expiresAt <= now
  ) {
    return undefined;
  }
  return {
    route: field.slice(0, first),
    tier: field.slice(first + 1, second),
    client: field.slice(second + 1),
    limit: limit as number,
    windowSeconds: windowSeconds as number,
    expiresAt,
    createdAt: typeof createdAt === "number" ? createdAt : 0,
    reason: typeof reason === "string" ? reason : "",
    setBy: typeof setBy === "string" ? setBy : "",
  };
}

/** Removes control characters and trims, so a reason is safe in a log line. */
export function cleanReason(reason: unknown): string {
  if (reason === undefined || reason === null) return "";
  if (typeof reason !== "string") throw new TypeError(`"reason" must be text`);
  // eslint-disable-next-line no-control-regex
  const cleaned = reason.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (cleaned.length > MAX_REASON_LENGTH) throw new TypeError(`"reason" must be at most ${MAX_REASON_LENGTH} characters`);
  return cleaned;
}

export interface OverrideStoreOptions {
  /** Redis hash holding the overrides. Tests use their own. */
  key?: string;
  /** How often to re-read the hash even without a notification. */
  reconcileMs?: number;
}

/**
 * The shared set of overrides, mirrored in memory on each replica. Without
 * start() it still works for the replica that writes (it updates its own
 * copy), which is what single-process tests rely on.
 */
export class OverrideStore {
  readonly key: string;
  readonly channel: string;
  private entries = new Map<string, Override>();
  private subscriber?: RedisClient;
  private timer?: NodeJS.Timeout;
  private refreshing?: Promise<void>;
  private again = false;
  private readonly reconcileMs: number;
  private lastErrorAt = 0;

  constructor(
    private readonly client: RedisClient,
    options: OverrideStoreOptions = {}
  ) {
    this.key = options.key ?? OVERRIDES_KEY;
    this.channel = `${this.key}:changed`;
    this.reconcileMs = options.reconcileMs ?? 30_000;
    registerScript(client, "overrideWrite", "overrideWrite.lua", 1);
  }

  /** The active override for a limiter key, if any. One Map lookup; no Redis. */
  get(field: string, now = Date.now()): Override | undefined {
    const entry = this.entries.get(field);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.entries.delete(field);
      this.publishGauge();
      return undefined;
    }
    return entry;
  }

  /** Active overrides as this replica sees them right now. */
  snapshot(now = Date.now()): Override[] {
    return [...this.entries.values()].filter((o) => o.expiresAt > now);
  }

  get size(): number {
    return this.snapshot().length;
  }

  /**
   * Subscribes for change notifications and starts the reconcile timer. The
   * subscriber is a separate connection (a subscribed connection can run no
   * other command); it re-reads the hash every time it (re)connects, so a
   * change made while it was disconnected is picked up on reconnect.
   */
  async start(): Promise<void> {
    if (this.timer) return;
    const subscriber = this.client.duplicate();
    this.subscriber = subscriber;
    subscriber.on("error", () => {
      // Reported through the main client's error log; the reconcile timer
      // covers the gap while this connection is down.
    });
    subscriber.on("message", (channel: string) => {
      if (channel === this.channel) void this.refresh();
    });
    subscriber.on("ready", () => {
      subscriber.subscribe(this.channel).then(
        () => this.refresh(),
        (err: Error) => this.logError("subscribe", err)
      );
    });
    // The main connection's (re)connect is a read too: the subscriber can be
    // ready before it, and changes made during an outage must not wait for
    // the next reconcile.
    this.client.on("ready", this.onClientReady);
    this.timer = setInterval(() => void this.refresh(), this.reconcileMs);
    this.timer.unref();
    // Before the main connection is up a read would only fail (the client
    // rejects commands while offline); the subscriber's "ready" reads instead.
    if (this.client.status === "ready") await this.refresh();
  }

  private readonly onClientReady = () => void this.refresh();

  async stop(): Promise<void> {
    this.client.off("ready", this.onClientReady);
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const subscriber = this.subscriber;
    this.subscriber = undefined;
    if (subscriber) {
      try {
        await subscriber.quit();
      } catch {
        subscriber.disconnect();
      }
    }
  }

  /**
   * Re-reads every override from Redis. Concurrent calls share one read, and
   * a call that arrives during a read queues exactly one more, so a burst of
   * notifications costs at most two reads. On error the last good copy stays
   * in use: overrides already applied keep applying until they expire.
   */
  refresh(): Promise<void> {
    if (this.refreshing) {
      this.again = true;
      return this.refreshing;
    }
    // Offline, a read can only fail; the "ready" listener re-reads on reconnect.
    if (this.client.status !== "ready") return Promise.resolve();
    this.refreshing = (async () => {
      try {
        do {
          this.again = false;
          const raw = await this.client.hgetall(this.key);
          const now = Date.now();
          const next = new Map<string, Override>();
          for (const [field, value] of Object.entries(raw)) {
            const parsed = parseOverride(field, value, now);
            if (parsed) next.set(field, parsed);
          }
          this.entries = next;
          this.publishGauge();
        } while (this.again);
      } catch (err) {
        this.logError("refresh", err as Error);
      } finally {
        this.refreshing = undefined;
      }
    })();
    return this.refreshing;
  }

  /** Creates or replaces an override and tells every replica. */
  async set(override: Override): Promise<{ replaced: boolean }> {
    const field = overrideField(override);
    const { route: _r, tier: _t, client: _c, ...value } = override;
    const existed = await this.client.overrideWrite(this.key, "set", field, JSON.stringify(value), String(Date.now()));
    this.entries.set(field, override);
    this.publishGauge();
    await this.notify();
    return { replaced: existed === 1 };
  }

  /** Removes an override early. Returns whether there was one. */
  async remove(target: Pick<Override, "route" | "tier" | "client">): Promise<boolean> {
    const field = overrideField(target);
    const existed = await this.client.overrideWrite(this.key, "del", field, "", String(Date.now()));
    this.entries.delete(field);
    this.publishGauge();
    await this.notify();
    return existed === 1;
  }

  /** Fresh from Redis, for the console: what every replica is (or within ms will be) applying. */
  async list(): Promise<Override[]> {
    await this.refresh();
    return this.snapshot().sort((a, b) => a.expiresAt - b.expiresAt);
  }

  private async notify(): Promise<void> {
    try {
      await this.client.publish(this.channel, String(Date.now()));
    } catch (err) {
      // The write itself succeeded; other replicas pick it up on their next
      // reconcile instead of immediately.
      this.logError("publish", err as Error);
    }
  }

  private publishGauge(): void {
    overridesActive.set(this.entries.size);
  }

  private logError(what: string, err: Error): void {
    const now = Date.now();
    if (now - this.lastErrorAt < 10_000) return;
    this.lastErrorAt = now;
    console.error(`[overrides] ${what} failed: ${err.message}`);
  }
}
