// The contract between the rate-limit middleware and a route's policy.
// Kept free of any Redis or limiter imports on purpose: the middleware
// depends only on this, so it (and its tests) can run without the app's
// Redis connection being opened as a side effect of an import.

import type { FailMode, RouteMode } from "./config.js";
import type { Algorithm, Limiter } from "./limiters/types.js";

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
