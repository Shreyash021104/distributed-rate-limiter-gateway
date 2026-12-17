import client from "prom-client";

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });

/**
 * Outcome of the rate-limit decision itself.
 * - allowed / rejected: the limiter ran and made a real decision.
 * - failed_open: the limiter could not run (Redis down, slow, or erroring)
 *   and the request was let through unmetered. This is the one that matters
 *   operationally — it means the gateway is currently not enforcing
 *   anything, which nothing else in the system would otherwise reveal.
 * - failed_closed: the limiter could not run and the route is configured to
 *   reject rather than run unmetered (failMode "closed"), so it got a 503.
 * - shadow_rejected: the route is in shadow mode and the limiter said no,
 *   but the request was let through anyway. This is the number to watch
 *   before switching a route to enforce: it is exactly who would get a 429.
 * - unauthorized: the route requires an API key and none (or an unknown one)
 *   was sent, or a bearer token did not verify. Never reaches Redis.
 * - identity_unavailable: the route limits by a JWT claim and the identity
 *   provider's signing keys could not be fetched, so the token could not be
 *   checked (503). Never reaches Redis.
 *
 * `route` and `tier` come from the gateway config, so their cardinality is
 * bounded by what the operator wrote, never by what clients send.
 */
export const requestsTotal = new client.Counter({
  name: "gateway_requests_total",
  help: "Requests seen by the gateway, labeled by algorithm and rate-limit outcome",
  labelNames: ["algorithm", "outcome", "route", "tier"] as const,
  registers: [registry],
});

// Two separate duration metrics, because conflating them hides the thing
// each is good for. The check histogram isolates the Redis round-trip — the
// cost the gateway itself adds — while the request histogram covers the
// whole hop including the upstream. Measuring only the first and calling it
// end-to-end (which this project used to do, by observing before next()
// rather than on response finish) makes the gateway look faster than any
// client actually experiences.
export const limiterCheckDuration = new client.Histogram({
  name: "gateway_limiter_check_duration_seconds",
  help: "Duration of the rate-limit check alone, including the Redis round-trip",
  labelNames: ["algorithm", "outcome"] as const,
  buckets: [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5],
  registers: [registry],
});

export const requestDuration = new client.Histogram({
  name: "gateway_request_duration_seconds",
  help: "End-to-end request duration, measured on response finish (limit check + proxy hop)",
  labelNames: ["algorithm", "outcome"] as const,
  buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
  registers: [registry],
});

export const limiterErrorsTotal = new client.Counter({
  name: "gateway_limiter_errors_total",
  help: "Rate-limit checks that failed (then served unenforced or rejected, per the route's failMode), by failure reason",
  labelNames: ["algorithm", "reason", "route"] as const,
  registers: [registry],
});

export const upstreamErrorsTotal = new client.Counter({
  name: "gateway_upstream_errors_total",
  help: "Requests that passed the rate limit but failed while being proxied upstream",
  labelNames: ["algorithm", "code", "route"] as const,
  registers: [registry],
});

/**
 * Config reloads by result: "applied" (new policy live), "unchanged" (file
 * re-read, identical content, nothing rebuilt), "rejected" (invalid file; the
 * previous policy keeps serving). Alert on rejected: it means the file on
 * disk is not what the gateway is enforcing.
 */
export const configReloadsTotal = new client.Counter({
  name: "gateway_config_reloads_total",
  help: "Route config reload attempts, by result (applied, unchanged, rejected)",
  labelNames: ["result", "trigger"] as const,
  registers: [registry],
});

/**
 * Always 1, labeled with the short hash of the config currently being
 * enforced. Comparing this label across replicas answers "did every instance
 * pick up the change?" in one query.
 */
export const configInfo = new client.Gauge({
  name: "gateway_config_info",
  help: "The route config version this instance is enforcing (value is always 1)",
  labelNames: ["version"] as const,
  registers: [registry],
});

/**
 * Bearer tokens refused on routes that limit by a JWT claim, by reason
 * (expired, signature, issuer, audience, algorithm, malformed, ...). A jump
 * in "expired" usually means a client stopped refreshing; a jump in
 * "signature" after a key rotation means a replica has the old public key.
 * Neither is visible from the 401 count alone.
 */
export const jwtRejectionsTotal = new client.Counter({
  name: "gateway_jwt_rejections_total",
  help: "Bearer tokens refused on JWT-keyed routes, by route and reason",
  labelNames: ["route", "reason"] as const,
  registers: [registry],
});

/**
 * Fetches of the identity provider's signing keys (JWKS), by result:
 * "success", "error" (the last good keys stay in use), or "throttled" (a
 * token with an unknown kid arrived within the minimum refetch interval and
 * no fetch was made). Alert on a run of "error": once the IdP rotates, tokens
 * signed with the new key will be refused until a fetch succeeds.
 */
export const jwksRefreshesTotal = new client.Counter({
  name: "gateway_jwks_refreshes_total",
  help: "JWKS signing key fetches, by result (success, error, throttled)",
  labelNames: ["result"] as const,
  registers: [registry],
});

export const jwksKeys = new client.Gauge({
  name: "gateway_jwks_keys",
  help: "Signing keys in the most recently fetched JWKS",
  registers: [registry],
});

/**
 * Calls to the admin API at /_admin/api, by action (overview, clients,
 * budget, reset, overrides, override_set, override_remove, keys, key_create, key_update,
 * key_revoke) and result (ok, unauthorized, invalid, error). Alert on any
 * "unauthorized": nobody but an operator should even know the path.
 */
export const adminRequestsTotal = new client.Counter({
  name: "gateway_admin_requests_total",
  help: "Admin API calls, by action and result",
  labelNames: ["action", "result"] as const,
  registers: [registry],
});

/**
 * Temporary per-client overrides this replica is applying. Compare across
 * replicas: they should agree within milliseconds of a change (pub/sub), or
 * at worst within the reconcile interval.
 */
export const overridesActive = new client.Gauge({
  name: "gateway_rate_limit_overrides_active",
  help: "Temporary per-client rate-limit overrides currently held by this instance",
  registers: [registry],
});

/**
 * Requests decided under a temporary override, by route and kind: "custom"
 * (a raised or lowered limit) or "blocked" (limit 0, answered 429 without
 * touching Redis). The request is also counted in gateway_requests_total as
 * usual, so existing dashboards keep adding up.
 */
export const overrideRequestsTotal = new client.Counter({
  name: "gateway_override_requests_total",
  help: "Requests decided under a temporary per-client override, by route and kind (custom, blocked)",
  labelNames: ["route", "kind"] as const,
  registers: [registry],
});

/**
 * API keys issued from the admin console (not the config file) that this
 * replica holds in memory. Replicas should agree within milliseconds of a
 * change (pub/sub), or at worst within the reconcile interval.
 */
export const managedApiKeys = new client.Gauge({
  name: "gateway_api_keys_managed",
  help: "API keys issued from the admin console that this instance currently holds",
  registers: [registry],
});
