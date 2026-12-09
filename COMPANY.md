# COMPANY.md: distributed-rate-limiter-gateway

The operating document for this repo, run as its own small company. Updated
after every leadership meeting (see `meetings/`). Written by Claude acting as
the leadership team; decisions only Shreyash can make are marked as his.

## Product

**Name:** distributed-rate-limiter-gateway (no rename without Shreyash's decision)

**One line:** a small, self-hostable API gateway that enforces rate limits
correctly across any number of gateway instances, with per-route budgets,
API-key tiers and a fail-open or fail-closed choice per route, from one JSON file.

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
- Upstash Redis free tier: 250 MB data, 500K commands per month; pay as you go $0.20 per 100K commands [5]. That is about $2 per million rate-limited requests.

## Leadership status (after 2026-12-09 18:15 meeting)

| Seat | Status | Top risk now |
|---|---|---|
| CEO | Gateway can now front a real API via config. | No release to pin yet. |
| CPO | Per-route limits, tiers, required keys shipped. | Config changes need a restart (no hot reload). |
| CTO | 45 tests (was 21), app factory with in-process e2e tests. | Sliding-window memory grows with limit; no guard. |
| CISO | 0 known vulnerabilities, SECURITY.md, Dependabot, CI read-only token. | Private vulnerability reporting is off (Shreyash). |
| COO | CI green, compose uses example config. | No semver release, CHANGELOG or image publishing. |
| CMO | README has a real recorded session of the new feature. | No topics, 0 stars, no launch drafts. |
| CFO | Real memory and command costs recorded above. | Users are not warned in-product about sliding-window memory. |
| GC | MIT; all deps MIT/Apache-2.0/ISC/BSD. Keys stored hashed only. | Demo keys are public; must be replaced by operators (documented). |

## Roadmap (prioritised)

1. [ ] v1.1.0 release: CHANGELOG.md, semver tag, GitHub release notes [COO]
2. [ ] Container image publishing workflow to GHCR, with steps for Shreyash [COO]
3. [ ] Hot reload of the route config on SIGHUP or file change, without dropping in-flight requests [CTO]
4. [ ] Cost-aware warning: refuse or warn at boot when a sliding-window route's limit makes per-client memory exceed a threshold [CFO/CTO]
5. [ ] Per-route key source: limit by a header other than X-API-Key, or by a JWT claim [CPO]
6. [ ] Admin endpoint (off by default, auth required) showing effective routes and each key's current budget [CPO]
7. [ ] Redis Cluster support verified with a test (scripts are single-key today) [CTO]
8. [ ] OpenTelemetry tracing across gateway and upstream [CTO]
9. [ ] Launch drafts in LAUNCH.md per the social post rules [CMO]
10. [ ] Repo topics, description and homepage via the REST API [CMO]
11. [ ] Good first issues (3-5) and issue/PR templates [COO/CMO]
12. [x] Config-driven routes: per-route limits, API-key tiers, required keys, per-route fail mode [CPO/CEO] (2026-12-09)
13. [x] Patch critical/high dependency advisories, lockfile from npmjs.org [CISO] (2026-12-09)

## Launch readiness checklist

- [x] LICENSE present (MIT, already chosen) [GC]
- [x] Repo public (already public) [CEO]
- [x] CI green on every PR [CTO/COO]
- [x] One-command quick start on a clean machine with a free no-key path (`docker compose up`, no account needed) [CPO/COO]
- [ ] README as landing page: pitch, real demo, usage, comparison vs real alternatives with sources (comparison table not yet in README) [CPO/CMO]
- [x] SECURITY.md, Dependabot, least-privilege CI token, no secrets in repo, known vulnerabilities fixed [CISO]
- [x] Branch protection on main requiring CI status checks only (no required reviews) [CISO/COO]
- [ ] CONTRIBUTING.md (present), CODE_OF_CONDUCT.md, issue and PR templates, 3-5 good first issues [COO/CMO]
- [ ] Semver tagged GitHub release with CHANGELOG.md [COO]
- [ ] Package or container publishing workflow prepared, with Shreyash's steps [COO]
- [x] Cost and business model section with real measured or sourced numbers [CFO]
- [ ] Repo description, homepage and GitHub topics set via the REST API [CMO]
- [ ] LAUNCH.md drafted per the social post rules [CMO]

**Launch ready: no (7 of 13).**

## Open decisions for Shreyash

- Enable private vulnerability reporting (repo Settings > Code security) so SECURITY.md's primary channel works.
- Whether the live Render demo should keep tracking `main` (it now serves the config-driven gateway; with no `GATEWAY_CONFIG` set it keeps the old 3 demo routes).
- Approve setting GitHub topics and description via the API (proposed: rate-limiting, api-gateway, redis, lua, nodejs, typescript, distributed-systems).

## Decision Log

- **2026-12-09.** Shreyash approved running this repo without required PR approvals (approving review count 0) while keeping the required CI status check `build-and-test`. Recorded by the first meeting.
- **2026-12-09 18:15.** First meeting. Shipped config-driven route policies (per-route limits, API-key tiers, required keys, per-route fail-open or fail-closed) with the critical/high dependency patches bundled. COO's release and CTO's hot reload deferred to next runs. [Minutes](meetings/2026-12-09-1815.md).

## Sources

1. Kong rate limiting plugin: https://developer.konghq.com/plugins/rate-limiting (policies `local`, `cluster`, `redis`; per service or route)
2. envoyproxy/ratelimit: https://github.com/lyft/ratelimit (YAML descriptors; Apache-2.0)
3. express-rate-limit 8.7.5 readme: https://unpkg.com/express-rate-limit@8.7.5/readme.md
4. Zuplo dynamic rate limiting: https://zuplo.com/docs/rate-limiting/dynamic-rate-limiting.md ; Unkey per-user limits: https://unkey.com/docs/cookbook/per-user-ratelimit
5. Upstash Redis pricing: https://upstash.com/pricing/redis.md (fetched 2026-12-09)
6. GitHub advisories fixed in this run: GHSA-jqcg-44mw-7w3h (proxy-addr), GHSA-vp89-2qrg-8fwc and GHSA-hvp5-3mrg-q5hg (http-proxy-middleware), GHSA-27r3-jxmh-p828 (body-parser), GHSA-q3jh-wrc6-jgq8 (follow-redirects)
7. Not verified: Kong's `fault_tolerant` option text (the config reference page could not be fetched this run); it is mentioned in the minutes from prior knowledge only.
