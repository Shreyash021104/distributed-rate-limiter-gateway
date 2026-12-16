// The contract between the rate-limit middleware and a route's policy.
// Kept free of any Redis or limiter imports on purpose: the middleware
// depends only on this, so it (and its tests) can run without the app's
// Redis connection being opened as a side effect of an import.

import type { FailMode, LimitBy, RouteMode } from "./config.js";
import type { JwtVerifier } from "./jwt.js";
import type { Algorithm, Limiter } from "./limiters/types.js";
import type { Override } from "./overrides.js";

/**
 * Everything the middleware needs to decide one request on one route: which
 * limiter applies to this caller, whether anonymous callers are allowed, and
 * what to do if the limiter itself is unavailable.
 */
export interface RoutePolicy {
  /** Empty for a bare limiter (tests, legacy callers); otherwise namespaces Redis keys per route. */
  readonly routeId: string;
  readonly algorithm: Algorithm;
  readonly failMode: FailMode;
  /** "shadow": count would-be rejections but never reject. */
  readonly mode: RouteMode;
  readonly requireApiKey: boolean;
  /**
   * The tier and limiter for a caller. `apiKey` is the raw header value or
   * undefined. `known` is false when the key is missing or not listed in the
   * config, which the middleware turns into a 401 on routes that require a key.
   */
  resolve(apiKey: string | undefined): { tier: string; limiter: Limiter; known: boolean };
  /** Who requests are counted against. Absent means "auto" (API key, else IP). */
  readonly limitBy?: LimitBy;
  /** 401 instead of falling back to IP when the limitBy identity is missing. */
  readonly requireIdentity?: boolean;
  /**
   * Every limiter this route can use, by tier name ("default" is the route's
   * own limit). Read by the admin console to look budgets up per tier; the
   * request path never touches it.
   */
  readonly tierLimiters?: ReadonlyMap<string, Limiter>;
  /**
   * Temporary per-client overrides set from the admin console. `lookup` takes
   * the same key the limiter is called with and is a Map lookup (no Redis);
   * `limiterFor` returns a limiter on this route's algorithm with the
   * override's limit and window, cached per (limit, window).
   */
  readonly overrides?: {
    lookup(key: string): Override | undefined;
    limiterFor(override: Override): Limiter;
  };
  /** Verifier and tier mapping for limitBy jwt. */
  readonly jwt?: {
    verifier: JwtVerifier;
    /** Claim whose value picks the tier, if any. */
    tierClaim?: string;
    /**
     * Limiter for a tier name taken from a verified token. Unknown names get
     * the route's own limit under the "default" label, so a token cannot
     * invent metric labels or tiers.
     */
    forTier(tier: string | undefined): { tier: string; limiter: Limiter };
  };
}

export const DEFAULT_TIER = "default";

/** Wraps a bare limiter as a policy with the original behaviour: fail open, no key required. */
export function policyFromLimiter(limiter: Limiter): RoutePolicy {
  return {
    routeId: "",
    algorithm: limiter.algorithm,
    failMode: "open",
    mode: "enforce",
    requireApiKey: false,
    resolve: () => ({ tier: DEFAULT_TIER, limiter, known: false }),
  };
}
