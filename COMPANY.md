# COMPANY.md: distributed-rate-limiter-gateway

The operating document for this repo, run as its own small company. Updated
after every leadership meeting (see `meetings/`). Written by Claude acting as
the leadership team; decisions only Shreyash can make are marked as his.

## Product

**Name:** distributed-rate-limiter-gateway (no rename without Shreyash's decision)

**One line:** a small, self-hostable API gateway that enforces rate limits
correctly across any number of gateway instances, with per-route budgets,
API-key or JWT-plan tiers, per-user limits keyed on a verified JWT claim (keys
fetched from your identity provider's JWKS), and a
fail-open or fail-closed choice per route, from one JSON file you can change
live and try in shadow mode first. Works on one Redis or a Redis Cluster
(managed cluster mode included), proven in CI on both. An operator console
shows who is limited, resets budgets, sets temporary per-client limits or
blocks that expire on their own, and issues, re-tiers and revokes customers'
API keys without a deploy.

**Problem.** In-process rate limiters (the default in most frameworks) give
each instance its own counter, so 3 replicas means 3x the limit. Fixing that
usually means adopting a large gateway (Kong, Envoy plus a separate rate-limit
service) or a hosted product. Teams with one Node or Python API and a Redis
they already run want something in between.

**Target user.** A backend developer or small team running 1-10 replicas of an
HTTP API behind a load balancer, who already has Redis and needs per-endpoint
and per-customer limits without running a full API management platform.

## Competitors (sources at the bottom)

| | What it is | How this differs |
|---|---|---|
| Kong Gateway rate-limiting plugin | Full gateway; plugin applied per service or route, counters `local`, `cluster` or `redis` [1] | Kong is a platform (database, admin API, plugins). This is one Node process and one JSON file, and it proves the multi-instance behaviour with tests in CI. |
| envoyproxy/ratelimit (Lyft) | Go service Envoy calls over gRPC; YAML "descriptors" per domain; Apache-2.0 [2] | Needs Envoy in front. Fail-open/closed is decided by the Envoy filter's failure mode, not the service. Here each route states it in the same file as its limit. |
| express-rate-limit | Express middleware; "built-in memory store", a custom store needed "to share hit counts across multiple nodes"; MIT [3] | A library inside your app, not a gateway in front of it. Memory store by default, so the multi-instance bug is the default. |
| Envoy Gateway / NGINX Gateway Fabric | Kubernetes gateways; both offer a measure-only mode: Envoy Gateway `shadowMode` ("the outcome is never enforced") [8], NGINX Gateway Fabric `dryRun` ("rate limit is not applied, but the number of excessive requests is accounted as usual") [9] | Kubernetes-only control planes. This has the same shadow mode on one Node process, plus live reload by SIGHUP or file watch, without Kubernetes. |
| Kong JWT plugin (open source) | Takes a static public key; users asked for JWKS URLs in 2018 and 2023 and were pointed to the commercial OpenID Connect plugin [17][18] | JWKS and OIDC discovery are in the MIT core. |
| Envoy `jwt_authn` | Fetches `remote_jwks` with a cache duration; docs say "OpenID Connect Discovery is not supported" [19] | Supports discovery, with the issuer check OIDC requires. |
| APISIX limit-count | Apache gateway plugin; a `jwt_claim` key type was requested as a new feature in issue #11918 ("Currently, the `limit-count` plugin supports only static keys") [12] | Ships per-claim limits today, verified before use. |
| Kong (open source) vs Tyk: reading and resetting a client's limit | Kong users asking for an endpoint to see whether a consumer is limited were told "There is no such option" [22]; reading usage meant response headers or a database table [23]. Tyk documents a reset endpoint and a "Reset Quota" button [24] | `/_admin` console and API in the MIT core: clients most limited first, a lookup that spends nothing, and reset. |
| envoyproxy/ratelimit and rate-limit-redis on Redis Cluster | envoyproxy/ratelimit has `REDIS_TYPE` single, sentinel or cluster [2][25]; rate-limit-redis added a separate `sendCommandCluster` option for node-redis clusters [26] | One env var (`REDIS_CLUSTER_NODES`), and a guard that refuses a cluster node behind `REDIS_URL` instead of failing open. |
| Unkey overrides (hosted) vs Kong (open source): one client's limit | Unkey stores per-identifier overrides; setting one "takes up to about a minute to apply everywhere" and removal is manual ("delete the override when the incident ends") [30]. A Kong user asked in 2019 for a way "To temporarily rate limit a user/ip that is misbehaving", with no answer in the thread [29] | Temporary overrides in the MIT core: every one expires on its own, reaches other replicas by pub/sub (2.7 to 6.8 ms measured), and costs the request path no Redis call. |
| Kong (open source) and Unkey (hosted): issuing keys | Kong creates a key-auth credential per consumer with `POST /consumers/{consumer}/key-auth` [34]; a 2023 user asking how to delete one from the admin portal got no answer in the thread [33]. Unkey issues prefixed keys and "stores only a hash" [31] | Issue, re-tier and revoke from the console or API in the MIT core; plaintext shown once, stored nowhere; every replica applies it in 3.6 to 8.5 ms with no Redis call per request. |
| Zuplo / Unkey (hosted) | Hosted API management with dynamic per-customer limits ("premium customers get higher throughput, free-tier users get a lower ceiling") [4] | Hosted and paid at scale. This is self-hosted, MIT, and the only cost is your Redis. |

## Business model

MIT open source, free to self-host. The user's running cost is their Redis
plus one small Node process per instance (see Cost below). No paid tier is
planned; the value to Shreyash is a credible, used portfolio project. A
hosted version is not on the roadmap.

## Cost (measured or sourced, CFO)

- One Redis command (EVALSHA) per rate-limited request. Measured in code: every limiter is one script call.
- Memory per client key, measured with `MEMORY USAGE` on Redis 7.0.15 (2026-12-09): token bucket 152 B, fixed window 104 B, sliding window 408 B at limit 5, 7,256 B at limit 100, 145,024 B at limit 1000.
- So 10,000 active clients on a token bucket is about 1.5 MB; the same clients on a sliding window with limit 1000 is about 1.45 GB. Prefer token bucket for high tier limits.
- JWT verification is CPU only, before Redis. Measured 2026-12-14 on one core (Xeon 2.1 GHz, Node 22.23): first verify HS256 7.0 us, RS256 30.5 us, ES256 87.6 us; repeat of a cached token about 0.2 us. At 1,000 rps of fresh ES256 tokens that is under 9% of one core; with normal token reuse it is negligible.
- JWKS (measured 2026-12-15, same machine): the first token after boot waited 26 to 29 ms for a local fetch; later fresh RS256 tokens 36 to 56 us. One fetch per cache period per replica: about 144 a day at the 600 s default. Demo JWKS with one key is 406 bytes. Unknown-kid refetches capped at one per 30 s, because IdP JWKS endpoints are rate limited (Auth0 community thread, June 2026 [20]).
- Redis Cluster (measured 2026-12-16, local 3 masters, Redis 7.0.15): still one script call per request, routed to the owning master. A console read of N clients is one pipeline per master, not per client. With one master down and no replicas, affected requests fail open in about 165 ms (was 320 ms with ioredis's default retry delays). Managed cluster prices not checked this run.
- Temporary overrides (measured 2026-12-17, Redis 7.0.15): no extra Redis call per request (in-memory copy per replica); a blocked client costs no Redis call at all. Propagation by pub/sub: 2.7 ms and 6.8 ms in two runs. Background cost: one HGETALL per replica every 30 s, about 86,400 a month, versus about 1.3 million for a 2 s poll. Storage: `MEMORY USAGE` of the hash was 352 B with 1 override and 22,728 B with 100.
- Issued API keys (measured 2026-12-17, Redis 7.0.15, Xeon 2.3 GHz): no extra Redis call per request; a key check is about 1 us (SHA-256 plus Map lookup). 1,000 keys are 240,552 B in Redis (`MEMORY USAGE`). Background cost: one `HGET` of a version field per replica every 30 s (about 86,400 a month), with a full re-read only after a change. Cross-replica: a new key accepted 4.2 to 8.5 ms, a revoke applied 3.6 to 6.4 ms after the API call returned (two gateway processes, 3 runs).
- Upstash Redis free tier: 250 MB data, 500K commands per month; pay as you go $0.20 per 100K commands [5]. That is about $2 per million rate-limited requests.

## Leadership status (after 2026-12-17 18:10 meeting)

| Seat | Status | Top risk now |
|---|---|---|
| CEO | A team can now onboard, upgrade and offboard customers' API keys without a deploy. | Still no published release or users. |
| CPO | Issue a key in one form, shown once with Copy; move tiers from a dropdown; revoke in one click. | Per-scope limits (roadmap 17) and per-key "last used" still missing. |
| CTO | 206 tests (188 standalone + 18 on a real 3-master cluster) + 6 proof scripts in CI. | Failover with replicas measured only without replicas; a replica booting during a Redis outage knows no issued keys. |
| CISO | Plaintext keys exist only in the create response; Redis and logs hold the SHA-256; `gwk_` prefix plus checksum makes leaks findable; revoke applies everywhere in ms. 0 audit findings. | Private vulnerability reporting off (Shreyash); client-chosen `{...}` hash tags. |
| COO | CHANGELOG 1.7.0 ready; 3 good first issues open. | Release and 8 Dependabot PRs wait on Shreyash. |
| CMO | README section with real two-replica output and a new screenshot; comparison paragraph with sources. | Topics unset (API refused a third time); 0 stars. |
| CFO | Version-counter reconcile keeps 10,000 keys off the wire every 30 s. | No measured monthly cost for a hosted deployment. |
| GC | No new dependency; competitor docs read only. | Code of conduct contact is an issue, not an email (Shreyash may change). |

## Roadmap (prioritised)

1. [ ] First release (now v1.7.0): CHANGELOG.md and version done; tag and GitHub release are Shreyash's click [COO]
2. [x] Container image publishing workflow to GHCR, with steps for Shreyash [COO] (2026-12-10)
3. [x] Hot reload of the route config on SIGHUP or file change, without dropping in-flight requests [CTO] (2026-12-10)
4. [x] Cost-aware warning at boot and reload for large sliding-window limits [CFO/CTO] (2026-12-10)
5. [x] Per-route key source: limit by a header, or by a verified JWT claim, with plan-claim tiers [CPO] (2026-12-14)
6. [x] Operator console and admin API (off by default, token required): effective routes, clients most limited first, budget lookup without spending, reset [CPO/COO] (2026-12-15)
7. [x] Redis Cluster support: `REDIS_CLUSTER_NODES`, cluster-aware console, mis-pointed `REDIS_URL` refused, 3-master cluster in CI [CTO] (2026-12-16)
8. [ ] OpenTelemetry tracing across gateway and upstream [CTO]
9. [x] Launch drafts in LAUNCH.md per the social post rules [CMO] (2026-12-15)
10. [ ] Repo topics, description and homepage via the REST API [CMO]
11. [ ] Good first issues (3-5) [COO/CMO] (issue/PR templates done 2026-12-10)
12. [x] Config-driven routes: per-route limits, API-key tiers, required keys, per-route fail mode [CPO/CEO] (2026-12-09)
13. [x] Patch critical/high dependency advisories, lockfile from npmjs.org [CISO] (2026-12-09)
14. [x] Shadow mode per route: measure a limit on live traffic before enforcing it [CPO] (2026-12-10)
15. [x] Issue API keys from the console and API (Redis store, shown once, re-tier, revoke, expiry, every replica in ms) [CEO/CPO/CISO] (2026-12-17)
16. [x] JWKS URL and OIDC discovery: fetch, cache and rotate the issuer's signing keys [CPO/CTO/CISO] (2026-12-15)
17. [ ] Per-claim limits beyond identity: e.g. a different limit per `scope` or per client app (`azp`) [CPO]
18. [ ] Token revocation hook (deny list in Redis by `jti`) for compromised tokens [CISO]
19. [x] API keys hashed before they become Redis keys [CISO] (2026-12-15)
20. [x] Temporary per-client overrides from the console: raise or block one client on one route until a set time, every replica, no per-request Redis cost [CPO/COO] (2026-12-17)
21. [ ] Neutralise client-chosen Redis Cluster hash tags (`{...}`) in key material, with a one-time counter reset note [CISO]
22. [ ] Measure cluster failover with replicas (promote a replica under load) and publish the numbers [CTO]
23. [ ] Overrides for every route at once ("block this IP everywhere for an hour") [CPO/CISO]
24. [ ] Use Redis 7.4 field expiry (HEXPIRE) for overrides when available, keeping the Lua path for 7.0 [CTO]
25. [ ] Per-key "last used" and request counts in the console, without a Redis write per request (batched per replica) [CPO/CFO]
26. [ ] Self-serve key rotation: issue a replacement and keep the old key valid for a grace period [CISO/CPO]

## Launch readiness checklist

- [x] LICENSE present (MIT, already chosen) [GC]
- [x] Repo public (already public) [CEO]
- [x] CI green on every PR [CTO/COO]
- [x] One-command quick start on a clean machine with a free no-key path (`docker compose up`, no account needed) [CPO/COO]
- [x] README as landing page: pitch, real demo, usage, comparison vs real alternatives with sources (comparison table added 2026-12-14) [CPO/CMO]
- [x] SECURITY.md, Dependabot, least-privilege CI token, no secrets in repo, known vulnerabilities fixed [CISO]
- [x] Branch protection on main requiring CI status checks only (no required reviews) [CISO/COO]
- [x] CONTRIBUTING.md (present), CODE_OF_CONDUCT.md (added 2026-12-16 from the canonical Contributor Covenant 2.1), issue and PR templates (done), good first issues #21, #22, #23 (opened 2026-12-17) [COO/CMO]
- [ ] Semver tagged GitHub release with CHANGELOG.md (CHANGELOG done; release needs Shreyash) [COO]
- [x] Package or container publishing workflow prepared, with Shreyash's steps [COO]
- [x] Cost and business model section with real measured or sourced numbers [CFO]
- [ ] Repo description, homepage and GitHub topics set via the REST API (description set; topics write refused from this environment, so Shreyash sets them) [CMO]
- [x] LAUNCH.md drafted per the social post rules [CMO] (2026-12-15)

**Launch ready: no (11 of 13).** Left: a tagged release, and topics (both Shreyash).

## Open decisions for Shreyash

- Publish the first release, now v1.7.0 (it includes everything in 1.1.0 to 1.6.0): Releases > Draft a new release > new tag `v1.7.0` on main > paste the 1.7.0 to 1.1.0 sections of CHANGELOG.md > Publish. This runs `.github/workflows/image.yml`, which pushes `ghcr.io/shreyash021104/distributed-rate-limiter-gateway:1.7.0` and `:latest` with the built-in GITHUB_TOKEN (no secret needed). Then, if he wants the image pullable by anyone, open the package (Profile > Packages) > Package settings > Change visibility > Public.
- Review the 8 open Dependabot PRs (#8 to #15). All checks are green; express 5.3, ioredis 6, http-proxy-middleware 4 and the Node 25 base image are major bumps worth reading first.
- Enable private vulnerability reporting (repo Settings > Code security) so SECURITY.md's primary channel works.
- Whether the live Render demo should keep tracking `main` (it now serves the config-driven gateway; with no `GATEWAY_CONFIG` set it keeps the old 3 demo routes).
- Set GitHub topics (repo page > About > gear icon): rate-limiting, api-gateway, redis, lua, nodejs, typescript, distributed-systems, rate-limiter, jwt, api-keys. The API write was refused from the automated environment on 2026-12-10, 2026-12-15 and 2026-12-17.
- Rewrite and post the LAUNCH.md drafts only when he wants to; nothing has been posted.
- Optional: CODE_OF_CONDUCT.md's contact line points to "open an issue asking for a private channel"; replace it with an email if he prefers.
- If the live Render demo tracks main: it gets the console only if `ADMIN_TOKEN` is set there. Leaving it unset keeps `/_admin` a 404, which is the safe default for a public demo.

## Decision Log

- **2026-12-17 18:10.** Shipped API keys issued from the console and API: create (plaintext shown once, only the SHA-256 stored), change tier, revoke, optional expiry, `apiKeyTiers` in the config; every replica applies a change in 3.6 to 8.5 ms with no Redis call per request. CEO's proposal won; CISO added the `gwk_` prefix and checksum, CFO the version-counter reconcile. CPO's per-scope limits and CTO's failover numbers are next. [Minutes](meetings/2026-12-17-1810.md).

- **2026-12-17 02:10.** Shipped temporary per-client overrides: from the console or `PUT /_admin/api/routes/:id/overrides`, raise or block (`limit: 0`) one client on one route for 1 minute to 30 days, with a reason. Every replica applies it from memory (no Redis call per request), updated by pub/sub, and it expires on its own. COO's proposal won; CFO's objection turned polling into pub/sub; CPO's per-scope limits are next. 3 good first issues opened. [Minutes](meetings/2026-12-17-0210.md).

- **2026-12-16 10:10.** Shipped Redis Cluster support: `REDIS_CLUSTER_NODES`, console reads grouped per master and listing on every master, and a guard that makes a gateway whose `REDIS_URL` is a cluster node report not ready (it used to fail open for 4 of 6 test clients while saying ready). A real 3-master cluster now runs in CI. Redis password redaction in logs and CODE_OF_CONDUCT.md bundled. CTO's proposal won as a correctness blocker. [Minutes](meetings/2026-12-16-1010.md).

- **2026-12-15 18:10.** Shipped the operator console: `ADMIN_TOKEN` turns on `/_admin`, showing routes as enforced, clients most limited first, a budget lookup that spends nothing, and a reset that applies on every replica. API keys are now hashed before they become Redis keys (CISO blocker, bundled). COO's proposal won; CTO's Redis Cluster test deferred a third time and is next meeting's default. [Minutes](meetings/2026-12-15-1810.md).

- **2026-12-15 02:10.** Shipped signing keys from the identity provider: `jwt.jwksUrl` or `jwt.oidcDiscovery`, cached with background refresh, one throttled refetch per unknown `kid` (rotation without restart), 503 when keys were never available, `/health` and metrics, a local demo IdP and `test:jwks` in CI. CPO's proposal won under CISO's conditions; CTO's Redis Cluster test deferred again. LAUNCH.md drafts and CHANGELOG 1.3.0 bundled. [Minutes](meetings/2026-12-15-0210.md).
- **2026-12-14 10:10.** Shipped per-route client identity: limit per verified JWT claim (e.g. `sub`, `org.id`) or per header, with the token's `plan` claim choosing the tier, 401s with RFC 6750 challenges and a rejection-reason metric. CPO's proposal won under CISO's verification conditions; CTO's Redis Cluster test deferred (scripts are single-key already). README comparison table and CHANGELOG 1.2.0 bundled. [Minutes](meetings/2026-12-14-1010.md).

- **2026-12-09.** Shreyash approved running this repo without required PR approvals (approving review count 0) while keeping the required CI status check `build-and-test`. Recorded by the first meeting.
- **2026-12-10 10:10.** Shipped live config reload (SIGHUP or file watch, invalid files refused, in-flight requests unaffected) and per-route shadow mode, with sliding-window memory warnings, CHANGELOG, v1.1.0 and a GHCR image workflow bundled. CTO's reload design won; CPO's shadow mode folded in; publishing the release left to Shreyash. [Minutes](meetings/2026-12-10-1010.md).
- **2026-12-09 18:15.** First meeting. Shipped config-driven route policies (per-route limits, API-key tiers, required keys, per-route fail-open or fail-closed) with the critical/high dependency patches bundled. COO's release and CTO's hot reload deferred to next runs. [Minutes](meetings/2026-12-09-1815.md).

## Sources

1. Kong rate limiting plugin: https://developer.konghq.com/plugins/rate-limiting (policies `local`, `cluster`, `redis`; per service or route)
2. envoyproxy/ratelimit: https://github.com/lyft/ratelimit (YAML descriptors; Apache-2.0)
3. express-rate-limit 8.7.5 readme: https://unpkg.com/express-rate-limit@8.7.5/readme.md
4. Zuplo dynamic rate limiting: https://zuplo.com/docs/rate-limiting/dynamic-rate-limiting.md ; Unkey per-user limits: https://unkey.com/docs/cookbook/per-user-ratelimit
5. Upstash Redis pricing: https://upstash.com/pricing/redis.md (fetched 2026-12-09)
6. GitHub advisories fixed in this run: GHSA-jqcg-44mw-7w3h (proxy-addr), GHSA-vp89-2qrg-8fwc and GHSA-hvp5-3mrg-q5hg (http-proxy-middleware), GHSA-27r3-jxmh-p828 (body-parser), GHSA-q3jh-wrc6-jgq8 (follow-redirects)
7. Not verified: Kong's `fault_tolerant` option text (the config reference page could not be fetched this run); it is mentioned in the minutes from prior knowledge only.
8. Envoy Gateway `RateLimitRule.ShadowMode`: https://raw.githubusercontent.com/envoyproxy/gateway/main/api/v1alpha1/ratelimit_types.go ("the outcome is never enforced"; "Only supported for Global Rate Limits")
9. NGINX Gateway Fabric rate limit policy: https://docs.nginx.com/nginx-gateway-fabric/traffic-management/rate-limit/ (`spec.rateLimit.dryRun`)
10. Tyk hot reload: https://tyk.io/docs/api-reference/hot-reload/hot-reload-a-single-node.md ("reloading configurations without having to stop serving requests")
11. Kong Nation, "JWT claim based rate limiting": https://discuss.konghq.com/t/jwt-claim-based-rate-limiting/3935 ("is there a way to use any claim in the jwt token as the basis for rate limiting?"; no claim-based answer in the thread)
12. APISIX issue #11918 (mailing-list copy): https://www.mail-archive.com/notifications@apisix.apache.org/msg146217.html ("A new key type, `jwt_claim`, will be introduced." as a proposal)
13. nginx kubernetes-ingress discussion #4911: https://github.com/nginx/kubernetes-ingress/discussions/4911 ("currently, it is not possible to use JWT claims (like sub) as a rate limiting key.")
14. Zuplo, "Why Rate Limiting by IP Breaks Your API" (2026-05-13): https://zuplo.com/blog/2026/05/13/dont-rate-limit-by-ip (`rateLimitBy` values `user`, `ip`, `function`, `all`; vendor content)
15. Kong Docs, rate limiting by header value with Key Auth: https://developer.konghq.com/support/kong-gateway-rate-limiting-by-header-value-w-key-auth-plugin/ (uses Rate Limiting Advanced plus Key Auth plus Consumer Groups)
16. Not verified this run: Kong plugin `limit_by` option values (the plugin page could not be fetched); envoyproxy/ratelimit shadow mode. Both are marked "Not checked" in the README table.
17. Kong Nation, "JWKS support in the JWT plugin" (2018-01-16): https://discuss.konghq.com/t/jwks-support-in-the-jwt-plugin/388 ("The JWT plugin currently requires a public key to be provided."; answer: OpenID Connect plugin, "only included in commercial version of Kong")
18. Kong Nation, "JWT verification via JWKS" (2023-09-15): https://discuss.konghq.com/t/jwt-verification-via-jwks/11908 (plugin "only has the ability to hold a static public key for verification")
19. Envoy JWT Authentication filter docs (1.41.0-dev): https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/jwt_authn_filter (`remote_jwks` "also specify cache duration"; "OpenID Connect Discovery is not supported"). Default cache duration not stated on that page; not verified.
20. Auth0 JSON Web Key Sets: https://auth0.com/docs/secure/tokens/json-web-tokens/json-web-key-sets ("Cache the JWKS for 5-10 minutes"; unknown `kid`: invalidate and refetch; "Limit how often you refetch on a cache miss"). Auth0 community "JWKS Rate Limit Question" (2026-06-16): https://community.auth0.com/t/jwks-rate-limit-question/200883 (community reply, not staff, about 429s on `/.well-known/jwks.json`).
21. Show HN rules: https://news.ycombinator.com/showhn.html ; r/selfhosted rules wiki (stored copy): https://axebps-redlib.hf.space/r/selfhosted/wiki/rules ; r/javascript blurb via https://thehiveindex.com/communities/r-node/ (not checked on reddit.com).
22. Kong Nation, "Check if consumer has been rate limited" (2019-03/04): https://discuss.konghq.com/t/check-if-consumer-has-been-rate-limited/3038 (asked for an endpoint or dashboard; reply: "There is no such option.")
23. Kong Nation, "Reading rate-limiting current status" (2018-04, reply 2021-03): https://discuss.konghq.com/t/reading-rate-limiting-current-status/834 (answer was response headers, which spend a request, or querying the `ratelimiting_metrics` table directly). Kong Nation, "Reset limit" (2022-04-27): https://discuss.konghq.com/t/reset-limit-2kk-call-request-community-version/10115 ("how we can reset or restart this count ?", no answer shown).
24. Tyk request quotas: https://tyk.io/docs/api-management/request-quotas (manual reset `POST /tyk/keys/reset/{key_id}` and a Dashboard "Reset Quota" button; the reset "directly deletes the corresponding quota tracking key in Redis").
25. envoyproxy/ratelimit README: https://github.com/envoyproxy/ratelimit (`REDIS_TYPE` "single", "sentinel" or "cluster"; read via a stored copy of commit f4e76690, partly as a summary, not verbatim)
26. rate-limit-redis PR #223 (merged): https://github.com/express-rate-limit/rate-limit-redis/pull/223 (adds `sendCommandCluster`; readme: "In cluster mode, node-redis requires a little extra information to help route the command to to correct server.")
27. ioredis 5.11.1 README (as shipped in the npm package): "All keys in a pipeline should belong to slots served by the same node"; "When using Redis Cluster, one pipeline per node is created"; "Special Note: Aws Elasticache Clusters with TLS" (`dnsLookup: (address, callback) => callback(null, address)`). https://github.com/redis/ioredis
28. AWS Knowledge Center, CROSSSLOT error: https://aws.amazon.com/premiumsupport/knowledge-center/elasticache-crossslot-keys-error-redis/ ("CROSSSLOT Keys in request don't hash to the same slot"; "keys must be in the same hash slot and not just the same node")
29. Kong Nation, "Dynamic ratelimiting settings in Kong" (2019-04-29): https://discuss.konghq.com/t/dynamic-ratelimiting-settings-in-kong/3415 ("To temporarily rate limit a user/ip that is misbehaving"; "the rate limit would need to be deleted"; only the question is shown, no reply)
30. Unkey ratelimit overrides: https://unkey.com/docs/platform/ratelimiting/overrides.md ("Give one identifier or a pattern its own limit without changing code."; "It takes up to about a minute to apply everywhere."; no expiry mentioned; "delete the override when the incident ends")
31. Unkey keys: https://www.unkey.com/docs/platform/apis/keys.md ("Unkey stores only a hash of it unless recoverable keys have been enabled."; optional prefix; keys can carry rate limits; revocation not described on that page)
32. GitHub, "Behind GitHub's new authentication token formats" (2021-04-05): https://github.blog/engineering/platform-security/behind-githubs-new-authentication-token-formats/ ("token prefixes are a clear way to make tokens identifiable"; "A checksum virtually eliminates false positives for secret scanning offline.")
33. Kong Nation, "Question related to kong credentials" (2023-04-27): https://discuss.konghq.com/t/question-related-to-kong-credentials/11454 ("can we delete the access from the admin portal?"; no reply shown)
34. Kong, creating a consumer credential with the Admin API: https://developer.konghq.com/support/how-can-a-consumer-credential-be-created-with-the-admin-api/ (`POST /consumers/{consumer}/key-auth`; whether keys are stored hashed is not stated on that page)
