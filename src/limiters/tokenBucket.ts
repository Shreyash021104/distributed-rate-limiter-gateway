import type { Redis } from "ioredis";
import { redis } from "../redis.js";
import { registerScript } from "./registerScript.js";
import { scanKeys, type ScanResult } from "./scan.js";
import { globEscape, type BudgetSnapshot, type InspectableLimiter, type LimitResult } from "./types.js";

declare module "ioredis" {
  interface RedisCommander<Context> {
    tokenBucket(
      key: string,
      capacity: string,
      refillRate: string,
      now: string,
      requested: string
    ): Promise<[number, string, number, number]>;
  }
}

export interface TokenBucketOptions {
  capacity: number;
  refillRatePerSecond: number;
}

export class TokenBucketLimiter implements InspectableLimiter {
  readonly algorithm = "token-bucket" as const;
  readonly limit: number;

  constructor(
    private readonly options: TokenBucketOptions,
    private readonly client: Redis = redis
  ) {
    this.limit = options.capacity;
    registerScript(this.client, "tokenBucket", "tokenBucket.lua", 1);
  }

  async check(key: string): Promise<LimitResult> {
    const [allowed, tokensRemaining, retryAfterMs, resetMs] = await this.client.tokenBucket(
      `tb:${key}`,
      String(this.options.capacity),
      String(this.options.refillRatePerSecond),
      String(Date.now()),
      "1"
    );
    return {
      allowed: allowed === 1,
      limit: this.limit,
      remaining: Number(tokensRemaining),
      retryAfterMs,
      resetMs,
    };
  }

  /**
   * Reads the bucket the same way tokenBucket.lua does (stored tokens plus
   * refill since the stored timestamp, capped at capacity) but writes
   * nothing, so looking at a client never costs it a token.
   */
  async peekMany(keys: string[]): Promise<BudgetSnapshot[]> {
    if (keys.length === 0) return [];
    const pipeline = this.client.pipeline();
    for (const key of keys) pipeline.hmget(`tb:${key}`, "tokens", "ts");
    const replies = (await pipeline.exec()) ?? [];
    const now = Date.now();
    const { capacity, refillRatePerSecond: rate } = this.options;
    return replies.map(([err, value]) => {
      if (err) throw err;
      const [rawTokens, rawTs] = value as [string | null, string | null];
      if (rawTokens === null || rawTs === null) {
        return { limit: capacity, remaining: capacity, retryAfterMs: 0, resetMs: 0, tracked: false };
      }
      const elapsedSeconds = Math.max(0, now - Number(rawTs)) / 1000;
      const tokens = Math.min(capacity, Number(rawTokens) + elapsedSeconds * rate);
      return {
        limit: capacity,
        remaining: Math.floor(tokens),
        retryAfterMs: tokens >= 1 ? 0 : Math.ceil(((1 - tokens) / rate) * 1000),
        resetMs: Math.ceil(((capacity - tokens) / rate) * 1000),
        tracked: true,
      };
    });
  }

  async reset(key: string): Promise<number> {
    return this.client.del(`tb:${key}`);
  }

  scan(prefix: string, maxKeys: number): Promise<ScanResult> {
    return scanKeys(this.client, this.scanPattern(prefix), maxKeys);
  }

  scanPattern(prefix: string): string {
    return `tb:${globEscape(prefix)}*`;
  }

  logicalKey(redisKey: string): string | undefined {
    return redisKey.startsWith("tb:") ? redisKey.slice(3) : undefined;
  }
}
