import { readBatch, type RedisClient } from "../redisCluster.js";
import { redis } from "../redis.js";
import { registerScript } from "./registerScript.js";
import { scanKeys, type ScanResult } from "./scan.js";
import { globEscape, type BudgetSnapshot, type InspectableLimiter, type LimitResult } from "./types.js";

declare module "ioredis" {
  interface RedisCommander<Context> {
    fixedWindow(key: string, limit: string, windowSeconds: string): Promise<[number, number]>;
  }
}

export interface FixedWindowOptions {
  limit: number;
  windowSeconds: number;
}

export class FixedWindowLimiter implements InspectableLimiter {
  readonly algorithm = "fixed-window" as const;
  readonly limit: number;

  constructor(
    private readonly options: FixedWindowOptions,
    private readonly client: RedisClient = redis
  ) {
    this.limit = options.limit;
    registerScript(this.client, "fixedWindow", "fixedWindow.lua", 1);
  }

  async check(key: string): Promise<LimitResult> {
    const windowMs = this.options.windowSeconds * 1000;
    const now = Date.now();
    const windowBucket = Math.floor(now / windowMs);
    const [allowed, count] = await this.client.fixedWindow(
      `fw:${key}:${windowBucket}`,
      String(this.options.limit),
      String(this.options.windowSeconds)
    );
    // Time left in the current window, computed from the boundary rather than
    // read back as the key's TTL. They aren't the same thing: the TTL starts
    // when the window's first request creates the key, which is usually
    // partway into the window, so it runs past the boundary and would
    // over-report. The boundary is what actually resets the counter, because
    // rolling over changes the key.
    const msUntilWindowRollover = windowMs - (now % windowMs);
    return {
      allowed: allowed === 1,
      limit: this.limit,
      remaining: Math.max(0, this.options.limit - count),
      retryAfterMs: allowed === 1 ? 0 : msUntilWindowRollover,
      resetMs: msUntilWindowRollover,
    };
  }

  private currentWindow(now: number): { bucket: number; msUntilRollover: number } {
    const windowMs = this.options.windowSeconds * 1000;
    return { bucket: Math.floor(now / windowMs), msUntilRollover: windowMs - (now % windowMs) };
  }

  /** Reads the current window's counter. Earlier windows no longer count, whatever they hold. */
  async peekMany(keys: string[]): Promise<BudgetSnapshot[]> {
    if (keys.length === 0) return [];
    const { bucket, msUntilRollover } = this.currentWindow(Date.now());
    // One GET per key rather than MGET: in a cluster, MGET across clients is
    // refused with CROSSSLOT. readBatch keeps it one round trip per node.
    const values = await readBatch(
      this.client,
      keys.map((key) => ["get", `fw:${key}:${bucket}`])
    );
    const { limit } = this.options;
    return values.map((value) => {
      const count = value === null ? 0 : Number(value);
      if (count === 0) return { limit, remaining: limit, retryAfterMs: 0, resetMs: 0, tracked: false };
      return {
        limit,
        remaining: Math.max(0, limit - count),
        retryAfterMs: count < limit ? 0 : msUntilRollover,
        resetMs: msUntilRollover,
        tracked: true,
      };
    });
  }

  async reset(key: string): Promise<number> {
    return this.client.del(`fw:${key}:${this.currentWindow(Date.now()).bucket}`);
  }

  scan(prefix: string, maxKeys: number): Promise<ScanResult> {
    return scanKeys(this.client, this.scanPattern(prefix), maxKeys);
  }

  scanPattern(prefix: string): string {
    return `fw:${globEscape(prefix)}*`;
  }

  /** Only the current window's counter is live; older ones are just waiting for their TTL. */
  logicalKey(redisKey: string): string | undefined {
    if (!redisKey.startsWith("fw:")) return undefined;
    const cut = redisKey.lastIndexOf(":");
    if (cut <= 3 || redisKey.slice(cut + 1) !== String(this.currentWindow(Date.now()).bucket)) return undefined;
    return redisKey.slice(3, cut);
  }
}
