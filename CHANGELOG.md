# Changelog

All notable changes to this project are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/). Nothing is tagged yet; 1.1.0 is
the first version intended to be tagged (see COMPANY.md, "Open decisions").

## [Unreleased]

## [1.7.0]

### Added
- Issue API keys from the admin console and API instead of the config file:
  `POST /_admin/api/keys` returns a new `gwk_` key once (the gateway stores
  only its SHA-256), `PATCH /_admin/api/keys/:id` changes its tier, name or
  note, `DELETE /_admin/api/keys/:id` revokes it, `GET /_admin/api/keys` lists
  every key the gateway accepts. Optional expiry of 1 to 3,650 days.
- Every replica applies an issued, changed or revoked key within milliseconds
  (pub/sub; 3.6 to 8.5 ms measured with two gateway processes) with no extra
  Redis call per request. The slow safety-net check reads one version counter
  and re-reads the key hash only when it changed.
- `gwk_` key format: 30 random base62 characters (about 178 bits) and a
  6-character CRC32 checksum, so leaked keys are identifiable and typos are
  caught without a lookup.
- `"apiKeyTiers"` in the config file: tiers that issued keys may be given,
  usable in route `tiers` without listing a key in the file.
- Console: an "API keys" card to issue (key shown once, with Copy), move
  between tiers, and revoke. Issued keys appear in the lookup dropdown and are
  named in the clients list and overrides.
- Metric `gateway_api_keys_managed`; admin actions `keys`, `key_create`,
  `key_update`, `key_revoke` in `gateway_admin_requests_total`.
- `test/keys.test.ts` (14 tests, two replicas) and an issued-key test on the
  real 3-master Redis Cluster in CI.

### Changed
- `GET /_admin/api/overview` lists issued keys too, and each API key entry has
  a `source` of `config` or `managed`.
- `OVERRIDES_RECONCILE_SECONDS` now also sets how often issued keys are
  re-checked.

## [1.6.0]

### Added
- Temporary per-client overrides from the admin console and API: give one
  client a different limit on one route, or block it (`limit: 0`), for 1
  minute to 30 days, with a reason. Expires on its own. `PUT`, `DELETE
  /_admin/api/routes/:id/overrides` and `GET /_admin/api/overrides`.
- Overrides apply on every replica with no extra Redis call per request: each
  replica keeps them in memory, updated by Redis pub/sub (measured 2.7 to 6.8
  ms in tests) and re-read every `OVERRIDES_RECONCILE_SECONDS` (default 30).
- Blocked clients get `429` with `Retry-After` set to the override's
  remaining time, without touching Redis. Responses under an override carry
  `X-RateLimit-Override: expires-in=<seconds>`.
- `"resetBudget": true` gives the client a full budget under the new limit at
  once (default on in the console).
- Console: a "Temporary overrides" card, an override form under every client
  lookup, and an override badge in the clients list.
- Metrics `gateway_rate_limit_overrides_active` and
  `gateway_override_requests_total{route,kind}`.
- `test/overrides.test.ts` (10 tests, including a two-replica propagation
  test) and an override test on the real 3-master Redis Cluster in CI.

## [1.5.0]

### Added
- Redis Cluster support: set `REDIS_CLUSTER_NODES` (seed nodes as `host:port`
  or `redis://` / `rediss://` URLs) and the gateway uses a cluster client. All
  three algorithms, tiers, per-user limits, shadow mode and the `/_admin`
  console work on a cluster. TLS clusters (ElastiCache) keep the hostname for
  certificate checks.
- Guard against the silent misconfiguration: a gateway whose `REDIS_URL`
  points at a cluster node logs why and reports not ready (`/ready` 503,
  `redis: "misconfigured: ..."`). Before, it connected, said ready, and failed
  open on every key another node owned (4 of 6 test clients unlimited).
- `/ready` and the console show `ready (cluster, N masters)`.
- `scripts/start-redis-cluster.sh` (local `redis-server` or Docker),
  `npm run test:cluster` (16 tests on a real 3-master cluster) and
  `npm run test:cluster-gateway` (two real gateways, 12 clients x 3
  algorithms), both in CI.
- CODE_OF_CONDUCT.md (Contributor Covenant 2.1).

### Fixed
- The console's batched reads no longer use one pipeline or `MGET` across
  clients, which a cluster refuses; they are grouped per node. Listing clients
  scans every master, not just one.
- The "connected" log line no longer prints the password in `REDIS_URL`.

## [1.4.0]

### Added
- Operator console at `/_admin`, on when `ADMIN_TOKEN` (32+ bytes) is set: the
  routes as enforced, every client with state on a route sorted most limited
  first, lookup of one client by API key name, IP, header value or token
  subject, and a Reset button that gives a client a full budget on every
  replica. Shadow routes show "would be limited".
- Admin API behind `Authorization: Bearer <ADMIN_TOKEN>`:
  `GET /_admin/api/overview`, `GET /_admin/api/routes/:id/clients`,
  `GET /_admin/api/routes/:id/budget`, `POST /_admin/api/routes/:id/reset`.
  Reading a budget never spends it; listing uses `SCAN` capped at 5,000 keys.
- `gateway_admin_requests_total{action,result}` metric; an audit log line per reset.
- Limiters can be inspected without consuming: `peekMany`, `reset`, `scan`.

### Changed
- API keys are stored in Redis as their SHA-256 (`key:<sha256>`), not as the
  raw key. Raw keys were visible to anyone who could run `SCAN` or `MONITOR`.
  Counters for API-key clients restart once on upgrade.
- `/_admin` is a reserved path: a route under it is refused at boot.

## [1.3.0]

### Added
- Signing keys from the identity provider: `jwt.jwksUrl`, or
  `jwt.oidcDiscovery: true` to find the JWKS through
  `<issuer>/.well-known/openid-configuration` (the document's `issuer` must
  match). Works with PEM `publicKeyFiles` side by side.
- Key rotation without a restart: a token whose `kid` is not cached triggers
  one refetch (at most one per 30 s, so made-up kids cannot flood the IdP).
  Keys are cached for `jwt.jwksCacheSeconds` (default 600) and refreshed in the
  background; a failed refresh keeps the last good keys. A config reload with
  the same key source keeps the cached keys.
- 503 with `Retry-After: 5` (reason `keys_unavailable`, outcome
  `identity_unavailable`) when the IdP's keys have never been fetched, instead
  of a 401 that would make clients discard a good token.
- `/health` shows the key source, key count and last fetch time;
  `gateway_jwks_refreshes_total{result}` and `gateway_jwks_keys` metrics.
- `npm run demo-idp`: a local OpenID Connect issuer (discovery, JWKS, token
  minting, rotation) for trying it without an account;
  `gateway.config.oidc.example.json`.
- `npm run test:jwks` in CI: rotation on a real gateway process, budgets not
  reset by rotation, fake kids throttled, IdP down gives 503.
- LAUNCH.md with draft launch posts (drafts only).

### Security
- JWKS: https only (http for localhost and 127.0.0.1), no redirects, 512 KB
  and 100 key caps (enforced while streaming), RSA keys under 2048 bits and
  symmetric (`oct`) or encryption keys ignored, private JWK members ignored.

## [1.2.0]

### Added
- Per-route client identity, `limitBy`: count requests per verified JWT claim
  (`{"jwtClaim": "sub"}`, nested paths like `"org.id"`), per header
  (`{"header": "X-Tenant-Id"}`), always per IP (`"ip"`), or as before
  (`"auto"`: X-API-Key, else IP). `requireIdentity: true` returns 401 instead
  of falling back to IP.
- Top-level `jwt` section: HS256/384/512 (secret from the env var named in
  `secretEnv`, never from the file, at least 32 bytes), RS256/384/512 and
  ES256/384 (`publicKeyFiles`, several for rotation), `issuer`, `audience`,
  `clockToleranceSeconds`, `requireExp`. `alg: none` and algorithm confusion
  are refused. No new dependency (node:crypto).
- `tierClaim` + `tiers`: a verified token's claim (e.g. `plan`) picks the
  route's tier.
- Invalid tokens get 401 with an RFC 6750 `WWW-Authenticate` challenge and are
  counted in `gateway_jwt_rejections_total{route,reason}`.
- Cache of the last 5,000 verified tokens (expiry re-checked on each hit).
- `npm run make-jwt` to mint local test tokens; example route `/api/me`;
  docker compose sets a demo `GATEWAY_JWT_SECRET`.
- README: per-user/per-tenant limits section with a recorded session, and a
  comparison table against Kong, envoyproxy/ratelimit, APISIX,
  express-rate-limit and Zuplo, with sources.

### Changed
- Header-keyed routes log a boot/reload warning that the header must be set by
  a trusted proxy. The reload diff now shows `limitBy` and JWT settings (never
  the secret). The config version now also covers JWT settings and key
  fingerprints, so versions differ from 1.1.0 for the same routes.

## [1.1.0]

### Added
- Live config reload: `SIGHUP` re-reads `GATEWAY_CONFIG`; with
  `GATEWAY_CONFIG_WATCH=true` the file is polled and re-applied on change. A
  valid file is swapped in for the next request while in-flight requests
  finish on the old one; an invalid file is refused and the previous policy
  keeps running.
- Shadow mode per route (`"mode": "shadow"`): the limiter runs against the
  real counters but never rejects; would-be rejections are counted as
  `outcome="shadow_rejected"`.
- `/health` reports the enforced config version, load time and route count;
  new metrics `gateway_config_info{version}` and
  `gateway_config_reloads_total{result,trigger}`.
- Warnings (not errors) for sliding-window limits above 1,000, with the
  measured per-client Redis cost, and for `failMode: "closed"` on a shadow
  route.
- `npm run test:hot-reload`: SIGHUPs a real gateway under load and asserts no
  request fails. Runs in CI.
- Container image workflow: builds and smoke-tests the image on pull
  requests; pushes to GHCR on a published release.
- Issue and pull request templates.
- Config-driven route policies (from #6): per-route upstream, algorithm,
  limit and window; API-key tiers with keys stored as SHA-256 only;
  `requireApiKey`; per-route `failMode`; `stripPrefix`; `route` and `tier`
  metric labels; `npm run hash-key`.
- SECURITY.md, Dependabot configuration, least-privilege CI token (from #6).

### Fixed
- Dependency advisories in proxy-addr, http-proxy-middleware, body-parser and
  follow-redirects; lockfile resolved from registry.npmjs.org (from #6).

## [1.0.0]

The original release: token bucket, sliding window log and fixed window
limiters as atomic Redis Lua scripts, proven correct across multiple gateway
instances; fast, counted fail-open; readiness drain on shutdown; upstream
timeouts; Prometheus metrics and a provisioned Grafana dashboard.
