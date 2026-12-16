import type { Request, Response, NextFunction } from "express";
import type { Limiter } from "./limiters/types.js";
import { policyFromLimiter, type RoutePolicy } from "./routePolicy.js";
import { identify } from "./identity.js";
import {
  requestsTotal,
  requestDuration,
  limiterCheckDuration,
  limiterErrorsTotal,
  jwtRejectionsTotal,
  overrideRequestsTotal,
} from "./metrics.js";

// Requests are keyed by the identity the route's `limitBy` names (see
// identity.ts): by default the API key when present, falling back to client
// IP, so the demo works out of the box without a client sending credentials.
//
// The IP path is only trustworthy if `trust proxy` is configured to match
// the real deployment (see env.ts): behind a load balancer with the default
// setting, req.ip is the balancer's address and every anonymous client in
// the world lands in one shared bucket.

// Which flavor of Redis failure caused a fail-open. Worth splitting: a
// timeout means Redis is up but too slow to sit in the request path, while
// unavailable means it's gone entirely. Those call for different responses
// during an incident, and a single "errors" counter can't tell them apart.
function failureReason(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (/timed? out/i.test(message)) return "timeout";
  if (/enableOfflineQueue|Connection is closed|ECONNREFUSED|Stream isn't writeable/i.test(message)) {
    return "unavailable";
  }
  return "other";
}

function isPolicy(value: Limiter | RoutePolicy): value is RoutePolicy {
  return typeof (value as RoutePolicy).resolve === "function";
}

/**
 * Rate-limit middleware for one route. Accepts either a full RoutePolicy
 * (per-route fail mode, API-key tiers, required keys; built from the gateway
 * config) or a bare Limiter, which behaves exactly as this middleware always
 * did: fail open, anonymous callers keyed by IP.
 */
export function rateLimitMiddleware(limiterOrPolicy: Limiter | RoutePolicy) {
  const policy = isPolicy(limiterOrPolicy) ? limiterOrPolicy : policyFromLimiter(limiterOrPolicy);
  const route = policy.routeId || "default";

  return async (req: Request, res: Response, next: NextFunction) => {
    const start = process.hrtime.bigint();
    const elapsedSeconds = () => Number(process.hrtime.bigint() - start) / 1e9;
    const apiKey = req.header("x-api-key") || undefined;
    const resolved = policy.resolve(apiKey);
    const { known } = resolved;
    let { tier, limiter } = resolved;
    const algorithm = limiter.algorithm;

    // Checked before Redis is touched: an unauthenticated caller should cost
    // the gateway a hash and a Map lookup, not a round-trip to the store
    // that every legitimate request depends on.
    if (policy.requireApiKey && !known) {
      requestsTotal.inc({ algorithm, outcome: "unauthorized", route, tier });
      res.setHeader("WWW-Authenticate", 'ApiKey header="X-API-Key"');
      res.status(401).json({
        error: "Unauthorized",
        message: apiKey ? "Unknown API key" : "This route requires an X-API-Key header",
      });
      return;
    }

    // Who this request counts against. Like the key check above, this runs
    // before Redis: verifying a token is CPU only (measured in COMPANY.md),
    // and a forged or expired token must not cost a round-trip to the store.
    const identity = await identify(req, policy, apiKey);
    if (!identity.ok) {
      if (identity.reason !== "missing") jwtRejectionsTotal.inc({ route, reason: identity.reason });
      if (identity.status === 503) {
        // The caller's token may be fine; the gateway could not get the
        // identity provider's keys to check it. Saying 401 here would tell
        // well-behaved clients to throw away a good token and log the user out.
        requestsTotal.inc({ algorithm, outcome: "identity_unavailable", route, tier });
        res.setHeader("Retry-After", "5");
        res.status(503).json({ error: "Service Unavailable", message: identity.message });
        return;
      }
      requestsTotal.inc({ algorithm, outcome: "unauthorized", route, tier });
      res.setHeader("WWW-Authenticate", identity.wwwAuthenticate);
      res.status(401).json({ error: "Unauthorized", message: identity.message });
      return;
    }
    // On a JWT-keyed route the verified token decides the tier, not the API
    // key: the token is the credential the route is built around.
    let tierFromToken = false;
    if (identity.fromToken && policy.jwt) {
      ({ tier, limiter } = policy.jwt.forTier(identity.jwtTier));
      tierFromToken = tier !== "default";
    }

    // Routes get separate budgets (a burst on /search must not eat /orders'
    // quota), and tiers get separate buckets so a key moved from free to pro
    // starts on the pro limit instead of inheriting a half-spent free bucket.
    const key = policy.routeId ? `${policy.routeId}:${tier}:${identity.key}` : identity.key;

    // A temporary override from the admin console, looked up in memory (the
    // replica's copy is kept current by pub/sub, see overrides.ts). It uses
    // the same Redis key as the normal limit, so raising a limit keeps what
    // the client already spent, and when the override expires the client is
    // back on its normal budget with nothing to clean up.
    const override = policy.routeId ? policy.overrides?.lookup(key) : undefined;
    let overrideHeader: string | undefined;
    if (override && policy.overrides) {
      const expiresInSeconds = Math.max(1, Math.ceil((override.expiresAt - Date.now()) / 1000));
      overrideHeader = `expires-in=${expiresInSeconds}`;
      if (override.limit === 0) {
        // Blocked: answered without touching Redis, so a blocked scraper
        // costs the gateway a Map lookup and nothing else.
        overrideRequestsTotal.inc({ route, kind: "blocked" });
        if (policy.mode === "shadow") {
          requestsTotal.inc({ algorithm, outcome: "shadow_rejected", route, tier });
          observeOnFinish(res, algorithm, "shadow_rejected", start);
          next();
          return;
        }
        requestsTotal.inc({ algorithm, outcome: "rejected", route, tier });
        observeOnFinish(res, algorithm, "rejected", start);
        res.setHeader("RateLimit-Limit", "0");
        res.setHeader("RateLimit-Remaining", "0");
        res.setHeader("RateLimit-Reset", String(expiresInSeconds));
        res.setHeader("X-RateLimit-Limit", "0");
        res.setHeader("X-RateLimit-Remaining", "0");
        res.setHeader("X-RateLimit-Reset", String(expiresInSeconds));
        res.setHeader("X-RateLimit-Override", overrideHeader);
        res.setHeader("Retry-After", String(expiresInSeconds));
        res.status(429).json({
          error: "Too Many Requests",
          message: "This client is temporarily blocked on this route",
          retryAfterMs: override.expiresAt - Date.now(),
        });
        return;
      }
      overrideRequestsTotal.inc({ route, kind: "custom" });
      limiter = policy.overrides.limiterFor(override);
    }

    let result;
    let outcome: "allowed" | "rejected";
    try {
      result = await limiter.check(key);
      outcome = result.allowed ? "allowed" : "rejected";
    } catch (err) {
      const reason = failureReason(err);
      limiterErrorsTotal.inc({ algorithm, reason, route });
      res.setHeader("X-RateLimit-Enforced", "false");

      // A shadow route never blocks because of the limiter, so it never fails
      // closed either: the whole promise of shadow mode is that turning it on
      // cannot change what a client sees.
      if (policy.failMode === "closed" && policy.mode !== "shadow") {
        // Some routes (login, password reset, payments) would rather refuse
        // than run unmetered: an outage of the limiter must not become an
        // open door for credential stuffing. 503 with a short Retry-After
        // says "try again shortly", which is honest: nothing is wrong with
        // the request itself.
        const failOutcome = "failed_closed";
        requestsTotal.inc({ algorithm, outcome: failOutcome, route, tier });
        limiterCheckDuration.observe({ algorithm, outcome: failOutcome }, elapsedSeconds());
        observeOnFinish(res, algorithm, failOutcome, start);
        console.error(`[${route}/${algorithm}] limiter check failed (${reason}), failing closed:`, err);
        res.setHeader("Retry-After", "1");
        res.status(503).json({
          error: "Service Unavailable",
          message: "Rate limiting is temporarily unavailable and this route is configured to fail closed",
        });
        return;
      }

      // If the limiter can't reach Redis, fail open rather than taking the
      // whole gateway down with it — a rate limiter that's temporarily too
      // permissive is a much smaller incident than the gateway 500ing on
      // every request because its dependency hiccuped.
      //
      // The part that makes this real rather than aspirational is that the
      // failure arrives in milliseconds (see the client options in
      // redis.ts), and that it's counted here. An uncounted fail-open is
      // arguably worse than a hard failure: the gateway silently stops
      // enforcing limits and every dashboard still shows green.
      const failOutcome = "failed_open";
      requestsTotal.inc({ algorithm, outcome: failOutcome, route, tier });
      limiterCheckDuration.observe({ algorithm, outcome: failOutcome }, elapsedSeconds());
      observeOnFinish(res, algorithm, failOutcome, start);
      console.error(`[${route}/${algorithm}] limiter check failed (${reason}), failing open:`, err);
      next();
      return;
    }

    if (policy.mode === "shadow") {
      // Same limiter, same Redis counters, same key as enforce mode, so the
      // numbers are exactly what enforcing would produce. The only
      // difference is that nothing reaches the client: no 429 and no
      // RateLimit headers advertising a budget that is not being applied.
      // Flipping the route to "enforce" (a config reload, no restart) then
      // starts rejecting precisely the requests counted here.
      const shadowOutcome = result.allowed ? "allowed" : "shadow_rejected";
      requestsTotal.inc({ algorithm, outcome: shadowOutcome, route, tier });
      limiterCheckDuration.observe({ algorithm, outcome: shadowOutcome }, elapsedSeconds());
      observeOnFinish(res, algorithm, shadowOutcome, start);
      next();
      return;
    }

    requestsTotal.inc({ algorithm, outcome, route, tier });
    limiterCheckDuration.observe({ algorithm, outcome }, elapsedSeconds());
    observeOnFinish(res, algorithm, outcome, start);

    // Both the IETF draft names (RateLimit-*) and the de-facto legacy ones
    // (X-RateLimit-*) — clients in the wild read either, and emitting only
    // Remaining, as this did before, leaves a caller unable to work out what
    // it's remaining *out of* or when it gets its budget back.
    const resetSeconds = Math.ceil(result.resetMs / 1000);
    const remaining = Math.max(0, Math.floor(result.remaining));
    res.setHeader("RateLimit-Limit", String(result.limit));
    res.setHeader("RateLimit-Remaining", String(remaining));
    res.setHeader("RateLimit-Reset", String(resetSeconds));
    res.setHeader("X-RateLimit-Limit", String(result.limit));
    res.setHeader("X-RateLimit-Remaining", String(remaining));
    res.setHeader("X-RateLimit-Reset", String(resetSeconds));
    res.setHeader("X-RateLimit-Algorithm", algorithm);
    if (known || tierFromToken) res.setHeader("X-RateLimit-Tier", tier);
    if (overrideHeader) res.setHeader("X-RateLimit-Override", overrideHeader);

    if (!result.allowed) {
      res.setHeader("Retry-After", String(Math.ceil(result.retryAfterMs / 1000)));
      res.status(429).json({
        error: "Too Many Requests",
        algorithm,
        retryAfterMs: result.retryAfterMs,
      });
      return;
    }

    next();
  };
}

// End-to-end timing has to be taken when the response actually finishes,
// which for an allowed request is after the proxy has round-tripped the
// upstream. `close` covers clients that hang up mid-response, so aborted
// requests don't silently vanish from the histogram.
function observeOnFinish(
  res: Response,
  algorithm: string,
  outcome: string,
  start: bigint
): void {
  let observed = false;
  const record = () => {
    if (observed) return;
    observed = true;
    requestDuration.observe(
      { algorithm, outcome },
      Number(process.hrtime.bigint() - start) / 1e9
    );
  };
  res.on("finish", record);
  res.on("close", record);
}
