import { createHash } from "node:crypto";
import type { RedisClient } from "./redisCluster.js";
import type { ApiKeyEntry, JwtSettings, RouteConfig } from "./config.js";
import type { Algorithm, Limiter } from "./limiters/types.js";
import { DEFAULT_TIER, type RoutePolicy } from "./routePolicy.js";
import { TokenBucketLimiter } from "./limiters/tokenBucket.js";
import { SlidingWindowLimiter } from "./limiters/slidingWindow.js";
import { FixedWindowLimiter } from "./limiters/fixedWindow.js";
import type { OverrideStore } from "./overrides.js";
import type { KeyStore } from "./keyStore.js";

export { DEFAULT_TIER, policyFromLimiter, type RoutePolicy } from "./routePolicy.js";

/** SHA-256 hex of an API key: the only form keys are stored or compared in. */
export function hashApiKey(apiKey: string): string {
  return createHash("sha256").update(apiKey, "utf-8").digest("hex");
}

/**
 * Lookup from key hash to tier. API keys are long random secrets, so a fast
 * hash is the right tool (as with GitHub's or Stripe's stored tokens): there
 * is no low-entropy password to brute-force, and the lookup sits on the hot
 * path of every request. Comparing by Map lookup on the digest also means no
 * byte-by-byte comparison of the secret itself happens in JS.
 */
export class ApiKeyIndex {
  private readonly tiers = new Map<string, string>();

  /**
   * `managed` is the store of keys issued from the admin console. Checked
   * after the config file's keys, by the same digest, so it costs one more
   * Map lookup and no Redis call. A key in the file wins if both list it.
   */
  constructor(
    entries: ApiKeyEntry[],
    private readonly managed?: KeyStore
  ) {
    for (const entry of entries) this.tiers.set(entry.sha256, entry.tier);
  }

  tierFor(apiKey: string | undefined): string | undefined {
    if (!apiKey) return undefined;
    const sha = hashApiKey(apiKey);
    return this.tiers.get(sha) ?? this.managed?.get(sha)?.tier;
  }

  get size(): number {
    return this.tiers.size;
  }
}

export function createLimiter(
  algorithm: Algorithm,
  limit: number,
  windowSeconds: number,
  client?: RedisClient
): Limiter {
  switch (algorithm) {
    case "token-bucket":
      return new TokenBucketLimiter({ capacity: limit, refillRatePerSecond: limit / windowSeconds }, client);
    case "sliding-window":
      return new SlidingWindowLimiter({ limit, windowMs: windowSeconds * 1000 }, client);
    case "fixed-window":
      return new FixedWindowLimiter({ limit, windowSeconds }, client);
  }
}

/**
 * Builds a route's policy. One limiter per tier is created up front, at
 * boot, so no allocation or config lookup beyond a Map get happens per
 * request.
 */
export function buildRoutePolicy(
  route: RouteConfig,
  keys: ApiKeyIndex,
  client?: RedisClient,
  jwt?: JwtSettings,
  overrides?: OverrideStore
): RoutePolicy {
  const base = createLimiter(route.algorithm, route.limit, route.windowSeconds, client);
  const byTier = new Map<string, Limiter>();
  for (const [tier, policy] of Object.entries(route.tiers)) {
    byTier.set(tier, createLimiter(route.algorithm, policy.limit, policy.windowSeconds, client));
  }
  const jwtTiers = new Set(jwt?.summary.tiers ?? []);
  const tierLimiters = new Map<string, Limiter>([[DEFAULT_TIER, base], ...byTier]);
  // Limiters for overrides, built on first use and kept for the life of this
  // policy (a config reload builds a new policy, so a changed algorithm gets
  // fresh ones). Bounded by the number of distinct (limit, window) pairs
  // among overrides, which the console caps.
  const overrideLimiters = new Map<string, Limiter>();
  return {
    routeId: route.id,
    algorithm: route.algorithm,
    failMode: route.failMode,
    mode: route.mode,
    requireApiKey: route.requireApiKey,
    limitBy: route.limitBy,
    requireIdentity: route.requireIdentity,
    tierLimiters,
    ...(overrides
      ? {
          overrides: {
            lookup: (key: string) => overrides.get(key),
            limiterFor(override) {
              const id = `${override.limit}/${override.windowSeconds}`;
              let limiter = overrideLimiters.get(id);
              if (!limiter) {
                limiter = createLimiter(route.algorithm, override.limit, override.windowSeconds, client);
                overrideLimiters.set(id, limiter);
              }
              return limiter;
            },
          } satisfies RoutePolicy["overrides"],
        }
      : {}),
    ...(route.limitBy.type === "jwt" && jwt
      ? {
          jwt: {
            verifier: jwt.verifier,
            tierClaim: jwt.summary.tierClaim,
            forTier(tier: string | undefined) {
              if (tier === undefined || !jwtTiers.has(tier)) return { tier: DEFAULT_TIER, limiter: base };
              return { tier, limiter: byTier.get(tier) ?? base };
            },
          },
        }
      : {}),
    resolve(apiKey) {
      const tier = keys.tierFor(apiKey);
      if (tier === undefined) return { tier: DEFAULT_TIER, limiter: base, known: false };
      // A known key whose tier has no override on this route gets the route's
      // own limit, but is still reported under its tier name in metrics.
      return { tier, limiter: byTier.get(tier) ?? base, known: true };
    },
  };
}
