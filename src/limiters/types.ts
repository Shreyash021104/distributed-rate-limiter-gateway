export interface LimitResult {
  allowed: boolean;
  /** The configured ceiling, echoed back so the middleware can emit RateLimit-Limit. */
  limit: number;
  /** Requests still available right now. */
  remaining: number;
  /** How long before this specific request could succeed. 0 when allowed. */
  retryAfterMs: number;
  /**
   * How long until the quota is fully restored (remaining === limit), which
   * is what the IETF RateLimit-Reset header actually means. It is not the
   * same as retryAfterMs: a client one token short can retry long before its
   * whole budget comes back.
   */
  resetMs: number;
}

export type Algorithm = "token-bucket" | "sliding-window" | "fixed-window";

export interface Limiter {
  readonly algorithm: Algorithm;
  readonly limit: number;
  check(key: string): Promise<LimitResult>;
}

/**
 * A client's budget as it stands, read without spending any of it. The same
 * numbers a request would see in its RateLimit headers, minus the request.
 */
export interface BudgetSnapshot {
  limit: number;
  /** Whole requests available right now (token buckets hold fractions; this is floored). */
  remaining: number;
  /** How long until one request would be allowed. 0 when one would be allowed now. */
  retryAfterMs: number;
  /** How long until the budget is full again. 0 when it already is. */
  resetMs: number;
  /** False when Redis holds nothing for this client: a full budget. */
  tracked: boolean;
}

/**
 * The operator side of a limiter: read budgets, list the clients that have
 * state in Redis, and give a client its full budget back. Kept separate from
 * Limiter so the hot path's contract (one method, check) stays as small as
 * it is, and stub limiters in tests do not have to implement it.
 */
export interface InspectableLimiter extends Limiter {
  /** Budgets for several clients in one Redis round trip, without consuming anything. */
  peekMany(keys: string[]): Promise<BudgetSnapshot[]>;
  /** Delete the client's state, so its next request starts on a full budget. Returns keys deleted. */
  reset(key: string): Promise<number>;
  /** Redis keys (raw, as stored) whose logical key starts with `prefix`, capped at `maxKeys`. */
  scan(prefix: string, maxKeys: number): Promise<{ keys: string[]; truncated: boolean }>;
  /** Redis MATCH pattern for every key this limiter could own under a logical prefix. */
  scanPattern(prefix: string): string;
  /**
   * Turns a Redis key found by scanning back into the logical key passed to
   * check(), or undefined when the Redis key is not live state of this
   * limiter (e.g. a fixed-window counter from a window that has already
   * rolled over and is only waiting to expire).
   */
  logicalKey(redisKey: string): string | undefined;
}

export function isInspectable(limiter: Limiter): limiter is InspectableLimiter {
  return typeof (limiter as InspectableLimiter).peekMany === "function";
}

/** Escapes Redis glob characters, so a prefix is matched literally by SCAN MATCH. */
export function globEscape(value: string): string {
  return value.replace(/[*?[\]\\]/g, (c) => `\\${c}`);
}
