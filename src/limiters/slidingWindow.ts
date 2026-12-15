import type { Redis } from "ioredis";
import { randomUUID } from "node:crypto";
import { redis } from "../redis.js";
import { registerScript } from "./registerScript.js";
import { scanKeys, type ScanResult } from "./scan.js";
import { globEscape, type BudgetSnapshot, type InspectableLimiter } from "./types.js";
import type { LimitResult } from "./types.js";

declare module "ioredis" {
  interface RedisCommander<Context> {
    slidingWindowLog(
      key: string,
      windowMs: string,
      limit: string,
      now: string,
      member: string
    ): Promise<[number, number, number, number]>;
  }
}

export interface SlidingWindowOptions {
  limit: number;
  windowMs: number;
}

export class SlidingWindowLimiter implements InspectableLimiter {
  readonly algorithm = "sliding-window" as const;
  readonly limit: number;

  constructor(
    private readonly options: SlidingWindowOptions,
    private readonly client: Redis = redis
  ) {
    this.limit = options.limit;
    registerScript(this.client, "slidingWindowLog", "slidingWindowLog.lua", 1);
  }

  async check(key: string): Promise<LimitResult> {
    const now = Date.now();
    // A random member per request, not just the timestamp, because two
    // requests can legitimately land in the same millisecond under load —
    // using the timestamp alone as the sorted-set member would silently
    // collapse them into a single log entry and undercount.
    const member = `${now}:${randomUUID()}`;
    const [allowed, count, retryAfterMs, resetMs] = await this.client.slidingWindowLog(
      `sw:${key}`,
      String(this.options.windowMs),
      String(this.options.limit),
      String(now),
      member
    );
    return {
      allowed: allowed === 1,
      limit: this.limit,
      remaining: Math.max(0, this.options.limit - count),
      retryAfterMs,
      resetMs,
    };
  }

  /**
   * Counts the log entries still inside the window, as slidingWindowLog.lua
   * would after evicting old ones, without evicting or adding anything.
   */
  async peekMany(keys: string[]): Promise<BudgetSnapshot[]> {
    if (keys.length === 0) return [];
    const now = Date.now();
    const { limit, windowMs } = this.options;
    const floor = `(${now - windowMs}`;
    const pipeline = this.client.pipeline();
    for (const key of keys) {
      pipeline.zcount(`sw:${key}`, floor, "+inf");
      pipeline.zrangebyscore(`sw:${key}`, floor, "+inf", "WITHSCORES", "LIMIT", 0, 1);
      pipeline.zrevrangebyscore(`sw:${key}`, "+inf", floor, "WITHSCORES", "LIMIT", 0, 1);
    }
    const replies = (await pipeline.exec()) ?? [];
    for (const [err] of replies) if (err) throw err;
    return keys.map((_key, i) => {
      const count = Number(replies[i * 3]![1]);
      const oldest = replies[i * 3 + 1]![1] as string[];
      const newest = replies[i * 3 + 2]![1] as string[];
      if (count === 0) return { limit, remaining: limit, retryAfterMs: 0, resetMs: 0, tracked: false };
      const until = (scores: string[]) => Math.max(0, Number(scores[1]) + windowMs - now);
      return {
        limit,
        remaining: Math.max(0, limit - count),
        // A slot frees when the oldest entry ages out, the full budget when the newest does.
        retryAfterMs: count < limit ? 0 : until(oldest),
        resetMs: until(newest),
        tracked: true,
      };
    });
  }

  async reset(key: string): Promise<number> {
    return this.client.del(`sw:${key}`);
  }

  scan(prefix: string, maxKeys: number): Promise<ScanResult> {
    return scanKeys(this.client, this.scanPattern(prefix), maxKeys);
  }

  scanPattern(prefix: string): string {
    return `sw:${globEscape(prefix)}*`;
  }

  logicalKey(redisKey: string): string | undefined {
    return redisKey.startsWith("sw:") ? redisKey.slice(3) : undefined;
  }
}
