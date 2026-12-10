# Changelog

All notable changes to this project are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/). Nothing is tagged yet; 1.1.0 is
the first version intended to be tagged (see COMPANY.md, "Open decisions").

## [Unreleased]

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
