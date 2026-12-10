import type { Request, Response, NextFunction } from "express";
import { createHash } from "node:crypto";
import type { Limiter } from "./limiters/types.js";
import { policyFromLimiter, type RoutePolicy } from "./routePolicy.js";
import {
  requestsTotal,
  requestDuration,
  limiterCheckDuration,
  limiterErrorsTotal,
} from "./metrics.js";

// Requests are keyed by API key when present, falling back to client IP.
// In production you'd require the API key and reject anonymous traffic
// outright; falling back to IP here just means the demo works out of the
// box without a client sending credentials.
//
// The IP path is only trustworthy if `trust proxy` is configured to match
// the real deployment (see env.ts) — behind a load balancer with the default
// setting, req.ip is the balancer's address and every anonymous client in
// the world lands in one shared bucket.
// Whatever the client sends becomes part of a Redis key, so its length can't
// be the client's choice. Unbounded, a caller can send a 16KB API key header
// (Node's limit) and mint a 16KB Redis key per request, each with a distinct
// value — turning a rate limiter, of all things, into a memory amplifier
// pointed at the store it depends on. Measured before this cap: a 7,000
// character header produced a 7,018 byte Redis key and was accepted.
//
// Oversized values are hashed rather than rejected: the point is to bound the
// key, not to guess which long strings are legitimate. A hash keeps the
// mapping stable, so an unusual-but-real key is still limited consistently
// instead of being handed a fresh bucket per request.
const MAX_KEY_MATERIAL_LENGTH = 128;

function boundKeyMaterial(value: string): string {
  if (value.length <= MAX_KEY_MATERIAL_LENGTH) return value;
  return `h:${createHash("sha256").update(value).digest("base64url")}`;
}

function clientKey(req: Request): string {
  const apiKey = req.header("x-api-key");
  return apiKey ? `key:${boundKeyMaterial(apiKey)}` : `ip:${boundKeyMaterial(req.ip ?? "unknown")}`;
}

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
    const { tier, limiter, known } = policy.resolve(apiKey);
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

    // Routes get separate budgets (a burst on /search must not eat /orders'
    // quota), and tiers get separate buckets so a key moved from free to pro
    // starts on the pro limit instead of inheriting a half-spent free bucket.
    const key = policy.routeId ? `${policy.routeId}:${tier}:${clientKey(req)}` : clientKey(req);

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
    if (known) res.setHeader("X-RateLimit-Tier", tier);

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
