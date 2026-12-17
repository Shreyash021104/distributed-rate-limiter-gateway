# Distributed Rate Limiter & API Gateway

A standalone gateway that sits in front of any backend, enforcing per-client rate
limits correctly even when the gateway itself is scaled to multiple instances behind
a load balancer — which is exactly the case a naive rate limiter gets wrong.

<p align="center">
  <img src="docs/demo.gif" alt="Live rate limiting: requests allowed then 429'd, plus the multi-instance and boundary-burst correctness tests passing" width="100%" />
  <br>
  <em>Live traffic hitting the limit, and the correctness tests that prove it. (<a href="docs/demo.mp4">full-quality video</a>)</em>
</p>

**Try it in 30 seconds** (see it live in the demo above, or run it yourself):

```bash
docker compose up          # starts the gateway + a mock upstream + Redis
curl -i http://localhost:8080/api/fw/hello -H "X-API-Key: demo"
```

Send it 21+ times in a row and watch it start returning `429` after the 20th:

```bash
for i in {1..25}; do curl -s -o /dev/null -w "%{http_code} " http://localhost:8080/api/fw/hello -H "X-API-Key: demo"; done
```

## Put it in front of your own API

Routes, limits and tiers live in one JSON file. Point `GATEWAY_CONFIG` at it
(`docker compose up` already uses [`gateway.config.example.json`](gateway.config.example.json)):

```json
{
  "defaults": { "upstream": "http://my-api:3000", "algorithm": "sliding-window", "limit": 20, "windowSeconds": 10 },
  "routes": [
    { "path": "/api/search", "limit": 5, "windowSeconds": 60, "tiers": { "pro": { "limit": 100 } } },
    { "path": "/auth/login", "algorithm": "fixed-window", "limit": 5, "windowSeconds": 60, "failMode": "closed" },
    { "path": "/partner", "requireApiKey": true, "stripPrefix": false },
    { "path": "/api" }
  ],
  "apiKeys": [
    { "name": "acme corp", "sha256": "<output of: npm run hash-key -- acme-secret-key>", "tier": "pro" }
  ]
}
```

What each route can set:

| Field | Default | What it does |
|---|---|---|
| `path` | required | Literal prefix. Longest prefix wins, whatever the order in the file. |
| `upstream` | `UPSTREAM_URL` | Where matching requests are proxied. Each route can point at a different backend. |
| `algorithm` | `sliding-window` | `token-bucket`, `sliding-window` or `fixed-window`. |
| `limit`, `windowSeconds` | `RATE_LIMIT`, `RATE_WINDOW_SECONDS` | The budget. Every route has its own, so a burst on search never spends the orders budget. |
| `tiers` | none | Bigger (or smaller) budgets per API-key tier, e.g. `{"pro": {"limit": 100}}`. |
| `failMode` | `open` | What happens if Redis is down: `open` serves unmetered (counted), `closed` returns `503` with `Retry-After: 1`. |
| `mode` | `enforce` | `shadow` checks and counts the limit but never rejects. See [below](#change-limits-live-and-try-them-in-shadow-first). |
| `requireApiKey` | `false` | Only keys listed in `apiKeys` get in; anything else gets `401` without touching Redis. |
| `stripPrefix` | `true` | `false` forwards `/partner/v1/x` as-is instead of `/v1/x`. |
| `limitBy` | `"auto"` | Who a request is counted against: `"auto"` (X-API-Key, else IP), `"ip"`, `{"header": "X-Tenant-Id"}`, or `{"jwtClaim": "sub"}` (a verified token's claim). See [below](#limit-per-user-or-per-tenant-not-per-ip). |
| `requireIdentity` | `false` | With a header or JWT `limitBy`: `401` when the header or token is missing, instead of falling back to IP. |

API keys are stored as SHA-256 only (`npm run hash-key -- <key>`, or pipe it on
stdin to keep it out of shell history). A config with a plaintext key, an
unknown field, a tier no key belongs to, or a path under `/health`, `/ready` or
`/metrics` refuses to boot and lists every problem with the route and field.

A real session against the example config (recorded from this repo, Redis up, then down):

```
$ for i in $(seq 7); do curl -s -o /dev/null -w "%{http_code} " localhost:8090/api/search/q -H "X-API-Key: free-user"; done
200 200 200 200 200 429 429
$ for i in $(seq 7); do curl -s -o /dev/null -w "%{http_code} " localhost:8090/api/search/q -H "X-API-Key: demo-pro"; done
200 200 200 200 200 200 200
$ curl -si localhost:8090/api/search/q -H "X-API-Key: demo-pro" | grep -i ratelimit
RateLimit-Limit: 100
RateLimit-Remaining: 92
RateLimit-Reset: 60
X-RateLimit-Tier: pro
$ curl -s -w " %{http_code}\n" localhost:8090/partner/v1/orders
{"error":"Unauthorized","message":"This route requires an X-API-Key header"} 401

# Redis unreachable:
$ curl -s -w " %{http_code} %{time_total}s\n" localhost:8091/auth/login
{"error":"Service Unavailable","message":"Rate limiting is temporarily unavailable and this route is configured to fail closed"} 503 0.007110s
$ curl -s -o /dev/null -w "%{http_code} %{time_total}s\n" localhost:8091/api/sw/hello
200 0.009722s
```

`demo-pro` and `demo-partner` are public demo keys baked into the example file.
Replace them before the gateway faces anything real.

Metrics carry `route` and `tier` labels (bounded by your config, never by what
clients send), so `sum by (route, outcome) (rate(gateway_requests_total[1m]))`
shows which endpoint is rejecting whom.

## Limit per user or per tenant, not per IP

An IP is a bad stand-in for a user. A whole office behind one NAT address shares
a single budget, and one person on a phone gets a new budget every time their
network changes. If your API already knows who the caller is, the limit should
follow that.

Each route can say who it counts against with `limitBy`:

- `{"jwtClaim": "sub"}`: the `sub` (or any claim, including nested paths like
  `"org.id"`) of a **verified** bearer token. The gateway checks the signature,
  `exp`, `nbf`, and the issuer and audience you configure before it trusts a
  claim. An unverified claim is never used, because a caller could mint a new
  subject per request and get a fresh budget every time.
- `{"header": "X-Tenant-Id"}`: the value of a header that a proxy in front of
  the gateway sets. The gateway warns at boot that this is only safe if that
  proxy overwrites the header.
- `"ip"`: always the client IP, even when an API key is sent.
- `"auto"` (default): the original behaviour, X-API-Key if present, else IP.

Tokens are verified with one top-level `jwt` section. The HMAC secret never
goes in the file; the file names the env var that holds it:

```json
"jwt": {
  "algorithms": ["RS256"],
  "publicKeyFiles": ["idp-public.pem"],
  "issuer": "https://login.example.com/",
  "audience": "orders-api",
  "tierClaim": "plan",
  "tiers": ["pro", "enterprise"]
}
```

- `algorithms`: `HS256/384/512` (with `secretEnv`, at least 32 bytes),
  `RS256/384/512` or `ES256/384` (with keys from your identity provider, see
  the next section, or `publicKeyFiles`, PEM, relative to the config file). `none` is always refused, and an HS token is never checked
  against a public key, which closes the classic algorithm-confusion attack.
- Several `publicKeyFiles` are tried in turn, so a key rotation is: add the new
  key, reload, switch your issuer over, remove the old key, reload.
- `tierClaim` + `tiers`: the verified token's `plan` claim picks the route's
  tier, the same `tiers` as API keys use. Values not listed in `tiers` get the
  route's own limit, so a token cannot invent a tier or a metric label.
- A token that is present but invalid always gets `401` with an RFC 6750
  `WWW-Authenticate: Bearer error="invalid_token"` challenge, and is counted in
  `gateway_jwt_rejections_total{route, reason}` (`expired`, `signature`,
  `issuer`, `audience`, ...). A spike in `expired` usually means a client
  stopped refreshing; a spike in `signature` after a rotation means a replica
  still has the old key.

Verification is CPU only, before any Redis call. Measured on one core of the
CI-class machine this was built on (Xeon 2.1 GHz, Node 22): a first-time
verify costs about 7 µs for HS256, 31 µs for RS256 and 88 µs for ES256. A
client sends the same token until it expires, so the last 5,000 verified tokens
are cached (expiry still re-checked on every request) and a repeat costs about
0.2 µs.

A real session against the example config (`docker compose up` sets a demo
`GATEWAY_JWT_SECRET`; tokens minted with `npm run make-jwt`):

```
$ ALICE=$(npm run -s make-jwt -- sub=alice); BOB=$(npm run -s make-jwt -- sub=bob)
$ CAROL=$(npm run -s make-jwt -- sub=carol plan=pro)
$ for i in $(seq 12); do curl -s -o /dev/null -w "%{http_code} " localhost:8090/api/me -H "Authorization: Bearer $ALICE"; done
200 200 200 200 200 200 200 200 200 200 429 429
$ curl -s -o /dev/null -w "%{http_code}\n" localhost:8090/api/me -H "Authorization: Bearer $BOB"
200
$ curl -si localhost:8090/api/me -H "Authorization: Bearer $CAROL" | grep -iE "^ratelimit-limit|tier"
RateLimit-Limit: 100
X-RateLimit-Tier: pro
$ EXPIRED=$(npm run -s make-jwt -- sub=alice ttl=-120)
$ curl -si localhost:8090/api/me -H "Authorization: Bearer $EXPIRED" | grep -iE "^HTTP|www-auth|^\{"
HTTP/1.1 401 Unauthorized
WWW-Authenticate: Bearer error="invalid_token", error_description="Bearer token has expired"
{"error":"Unauthorized","message":"Bearer token has expired"}
$ curl -s -w " %{http_code}\n" localhost:8090/api/me
{"error":"Unauthorized","message":"This route requires an Authorization: Bearer token"} 401
$ curl -s localhost:8090/metrics | grep gateway_jwt_rejections
gateway_jwt_rejections_total{route="me",reason="expired"} 1
```

Alice and Bob came from the same IP. Keyed by IP, Alice's ten requests would
have used up Bob's budget too.

The claim or header value becomes part of a Redis key, which expires with the
window. It is never logged and never used as a metric label (a test checks
this), so a `sub` that is an email address does not end up in Prometheus.

What it does not do: check revocation, or replace your auth. It is a rate
limiter that needs to know who you are, not a full auth layer; keep
authenticating in your API.

### Keys straight from your identity provider (JWKS and OIDC discovery)

Auth0, Okta, Keycloak, Cognito, Entra ID, Google and Clerk all publish their
public signing keys as a JWKS at a URL, and rotate them on their own schedule.
Point the gateway at the issuer and it finds the keys itself:

```json
"jwt": {
  "algorithms": ["RS256"],
  "issuer": "https://your-tenant.us.auth0.com/",
  "oidcDiscovery": true
}
```

or give the JWKS URL directly with `"jwksUrl": "https://.../jwks.json"`.

- With `oidcDiscovery`, the gateway reads `<issuer>/.well-known/openid-configuration`
  and takes `jwks_uri` from it. The document's `issuer` must match yours
  exactly, so a discovery document cannot point trust at someone else's keys.
- Keys are cached for `jwksCacheSeconds` (default 600, the 5 to 10 minutes
  Auth0 recommends). When the cache is old it is refreshed in the background
  while the current keys keep working, and a failed refresh keeps the last
  good set, so an IdP blip does not log anyone out.
- A token whose `kid` is not in the cache triggers one refetch: that is how a
  rotation is picked up, on the next request, with no restart and no reload.
  Those refetches are limited to one per 30 seconds, so a stream of tokens with
  made-up `kid`s cannot turn the gateway into a load generator against your
  IdP (whose JWKS endpoint is itself rate limited).
- https only (plain http is allowed for `localhost` and `127.0.0.1`, for local
  testing), no redirects, at most 512 KB and 100 keys. Only RSA (2048 bits or
  more) and EC signature keys are used; a JWK's own `alg` is respected.
- If the keys have never been fetched (IdP down at boot), a request with a
  token gets `503` with `Retry-After: 5`, not `401`: the token may be fine,
  and a 401 tells clients to throw it away. Counted as
  `gateway_jwt_rejections_total{reason="keys_unavailable"}`.
- `/health` shows where the keys come from, how many are loaded and when they
  were fetched (never the keys themselves); `gateway_jwks_refreshes_total{result}`
  and `gateway_jwks_keys` are in `/metrics`.

Try it without an account: `npm run demo-idp` starts a tiny local issuer
(discovery, JWKS, `/token?sub=...`, `POST /rotate`). A real session with
`GATEWAY_CONFIG=gateway.config.oidc.example.json npm run dev`:

```
$ TOKEN=$(curl -s "http://127.0.0.1:9100/token?sub=alice")
$ for i in 1 2 3 4; do curl -s -o /dev/null -w "%{http_code} " -H "Authorization: Bearer $TOKEN" localhost:8080/api/me; done
200 200 200 429
$ curl -s -X POST http://127.0.0.1:9100/rotate
{"kid":"25ae18ee","published":["25ae18ee","4c01a00d"]}
$ TOKEN2=$(curl -s "http://127.0.0.1:9100/token?sub=bob&plan=pro")
$ curl -s -i -H "Authorization: Bearer $TOKEN2" localhost:8080/api/me | grep -iE "^HTTP|^ratelimit-(limit|remaining)|x-ratelimit-tier"
HTTP/1.1 200 OK
RateLimit-Limit: 100
RateLimit-Remaining: 99
X-RateLimit-Tier: pro
$ curl -s localhost:8080/health    # the "jwks" part:
"jwks": { "source": "discovery:http://127.0.0.1:9100", "keys": 2, "fetchedAt": "2026-12-14T20:47:44.477Z" }
```

Bob's token was signed with a key the gateway had never seen; it fetched the
new set once and accepted it. `npm run test:jwks` (in CI) proves the same
against a real gateway process, plus that a rotation does not reset anyone's
budget and that 30 tokens with fake `kid`s cause at most one fetch.

Cost: one small fetch per cache period per replica (the demo JWKS is 406 bytes
for one key), about 144 fetches a day at the default. Measured on the same
machine: the first token after boot waited about 26 to 29 ms for a local
fetch (a real IdP is a network round trip away), and later fresh RS256 tokens
cost 36 to 56 µs, the same order as PEM keys.

## How it compares

| | Where it runs | Limit by a JWT claim | Measure-only mode | Multi-instance counters |
|---|---|---|---|---|
| **This gateway** | One Node process + your Redis | Yes, verified, keys from your IdP's JWKS (`limitBy.jwtClaim`) | Yes (`mode: shadow`) | Redis Lua, proven in CI |
| [Kong rate-limiting](https://developer.konghq.com/plugins/rate-limiting) | Kong Gateway (database or DB-less) | Users asked in 2019 and 2022 with no answer in the thread ([Kong Nation](https://discuss.konghq.com/t/jwt-claim-based-rate-limiting/3935)); per consumer instead | Not checked | `local`, `cluster` or `redis` |
| [envoyproxy/ratelimit](https://github.com/lyft/ratelimit) | Go service called by Envoy | Through Envoy rate-limit descriptors set in Envoy config | Not checked | Redis |
| [APISIX limit-count](https://www.mail-archive.com/notifications@apisix.apache.org/msg146217.html) | APISIX | Requested as a new `jwt_claim` key type (issue #11918) | Not checked | Redis |
| [express-rate-limit](https://unpkg.com/express-rate-limit@8.7.5/readme.md) | Inside your Express app | Write your own `keyGenerator` | No | Needs an external store |
| [Zuplo](https://zuplo.com/blog/2026/05/13/dont-rate-limit-by-ip) (hosted) | Hosted edge | Yes (`rateLimitBy: user`) | Not checked | Managed |

"Not checked" means not verified for this table, not "absent".

On JWKS specifically: Kong's open-source JWT plugin takes a static public key;
users asked for JWKS URLs in [2018](https://discuss.konghq.com/t/jwks-support-in-the-jwt-plugin/388)
and [2023](https://discuss.konghq.com/t/jwt-verification-via-jwks/11908) and
were pointed to the OpenID Connect plugin in Kong's commercial edition.
Envoy's `jwt_authn` filter fetches `remote_jwks`, but its docs say OpenID
Connect discovery is not supported ([Envoy docs](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/jwt_authn_filter)).

On issuing API keys: Kong creates a key-auth credential per consumer through
its Admin API (`POST /consumers/{consumer}/key-auth`,
[Kong docs](https://developer.konghq.com/support/how-can-a-consumer-credential-be-created-with-the-admin-api/)),
and a 2023 forum question asking how to delete one from the admin portal shows
no answer ([Kong Nation](https://discuss.konghq.com/t/question-related-to-kong-credentials/11454)).
Unkey (hosted) issues keys with a prefix and "stores only a hash of it"
([Unkey docs](https://www.unkey.com/docs/platform/apis/keys.md)). Here key
issuing, tier changes and revocation are in the MIT core, self-hosted, and the
plaintext is shown once and stored nowhere.

On Redis Cluster: envoyproxy/ratelimit has a `REDIS_TYPE=cluster` setting
([README](https://github.com/envoyproxy/ratelimit)), and express-rate-limit's
Redis store added a separate `sendCommandCluster` option for node-redis
clusters ([rate-limit-redis PR #223](https://github.com/express-rate-limit/rate-limit-redis/pull/223)).
Here it is one environment variable, and CI runs the limits and the admin
console against a real 3-master cluster.

## Change limits live, and try them in shadow first

Two things make a rate limit scary to change on a real API: a restart of every
replica, and not knowing who the new limit will hit until they are already
getting `429`s. Both are handled:

- **Live reload.** Send `SIGHUP` (`kill -HUP <pid>`, or
  `docker compose kill -s SIGHUP gateway-a gateway-b`), or set
  `GATEWAY_CONFIG_WATCH=true` and just save the file (`docker compose up` has it
  on). The file is validated with the same rules as at boot. A valid file is
  swapped in for the next request; requests already in flight finish on the old
  one. An invalid file is refused, every problem is logged, and the previous
  policy keeps running. Counters live in Redis and are keyed by route, tier and
  client, so a reload never hands anyone a fresh budget.
- **Shadow mode.** `"mode": "shadow"` on a route runs the real limiter against
  the real counters but always lets the request through, with no `429` and no
  `RateLimit-*` headers. Every request it would have rejected is counted as
  `outcome="shadow_rejected"`. When that number looks right, change the route to
  `"enforce"` and reload. It costs exactly what enforcing costs (one Redis
  call per request). Same idea as `shadowMode` in Envoy Gateway and `dryRun`
  in NGINX Gateway Fabric.

A real session against the example config, gateway running with
`GATEWAY_CONFIG_WATCH=true`, nothing restarted at any point:

```
$ for i in $(seq 5); do curl -s -o /dev/null -w "%{http_code} " localhost:8090/api/export/csv -H "X-API-Key: reporter"; done
200 200 200 200 200
$ curl -s localhost:8090/metrics | grep 'gateway_requests_total.*shadow_rejected'
gateway_requests_total{algorithm="token-bucket",outcome="shadow_rejected",route="export",tier="default"} 2
$ curl -s localhost:8090/health
{"ok":true,"instance":"demo","config":{"version":"9f19468bf6e0","loadedAt":"2026-12-10T04:47:40.074Z","routes":7}}

# edit the file: "mode": "shadow" -> "mode": "enforce"
$ for i in $(seq 3); do curl -s -o /dev/null -w "%{http_code} " localhost:8090/api/export/csv -H "X-API-Key: reporter"; done
429 429 429

# a typo in the next edit: "limit": "lots"
$ curl -s localhost:8090/health
{"ok":true,"instance":"demo","config":{"version":"aa25c5a97f66","loadedAt":"2026-12-10T04:47:50.044Z","routes":7}}
```

And what the gateway logged:

```
[config] reload (watch) applied: 9f19468bf6e0 -> aa25c5a97f66
  ~ route export: /api/export token-bucket 3/60s fail-open shadow -> http://localhost:9000  =>  /api/export token-bucket 3/60s fail-open enforce -> http://localhost:9000
[config] reload (watch) rejected, still enforcing aa25c5a97f66:
Invalid gateway config (gateway.config.json):
  - routes[5].limit must be a positive integer, got "lots"
```

The `version` in `/health` (also exported as `gateway_config_info{version}`) is
a hash of the enforced policy, so checking every replica picked up a change is
one query. `gateway_config_reloads_total{result="rejected"}` is the one to alert
on: it means the file on disk is not what the gateway is enforcing.

At boot and on every reload the gateway also warns about sliding-window limits
above 1,000, with the measured cost: about 145 bytes of Redis per request in
the window, per client (a limit of 5,000 is about 708 KB per active client),
against a flat 152 bytes for a token bucket.

## See who is being limited, and unblock them

The question every rate limiter gets from support: "customer X says they are
being throttled. Are they? Can you unblock them?" Set `ADMIN_TOKEN` (32 bytes
or more, e.g. `openssl rand -hex 32`) and open `/_admin` on any replica.
`docker compose up` sets a demo token, so http://localhost:8080/_admin works
straight away with `demo-only-admin-token-change-me-0123456789`.

<p align="center">
  <img src="docs/admin-console.png" alt="Gateway console: routes table, a lookup of the demo pro customer showing 95 of 100 left, and the clients on /api/search sorted with the limited one first" width="100%" />
  <br>
  <em>Screenshot of the real console, taken after the curl session below.</em>
</p>

- **Routes as enforced**: limits, tiers, algorithm, what each route counts by,
  shadow or enforce, and the config version (it follows live reloads).
- **Clients most limited first**: everyone with state in Redis on a route, with
  their remaining budget and when it is full again. API keys show their name
  from the config, never the key. A shadow route says "would be limited".
- **Look one client up** by API key name, IP, header value or token subject.
  Reading a budget never spends any of it.
- **Reset** gives a client a full budget at once. Counters live in Redis, so the
  reset applies on every replica. Each reset is written to the log.

The same thing as an API (every call needs `Authorization: Bearer $ADMIN_TOKEN`):

```
$ curl -s localhost:8090/_admin/api/overview
{"error":"Unauthorized","message":"Send Authorization: Bearer <ADMIN_TOKEN>"}
$ curl -s localhost:8090/_admin/api/routes/search/clients -H "Authorization: Bearer $ADMIN_TOKEN"
{"route":"search","mode":"enforce","total":3,"limited":1,"clients":[
  {"tier":"default","client":"key:c786432f...","label":"unlisted API key c786432f","limit":5,"remaining":0,"retryAfterMs":59780,"limited":true,...},
  {"tier":"default","client":"ip:127.0.0.1","label":"IP 127.0.0.1","limit":5,"remaining":2,...},
  {"tier":"pro","client":"key:de456227...","label":"API key \"demo pro customer\"","limit":100,"remaining":88,...}],...}
$ curl -s -X POST localhost:8090/_admin/api/routes/search/reset -H "Authorization: Bearer $ADMIN_TOKEN" \
    -H "Content-Type: application/json" -d '{"apiKey":"demo pro customer"}'
{"reset":true,"route":"search","tier":"pro","label":"API key \"demo pro customer\"","limit":100,"remaining":100,...}
```

| Endpoint | What it does |
|---|---|
| `GET /_admin/api/overview` | Effective routes, API key names and tiers (hash prefix only, config file and issued), JWT summary, config version |
| `GET /_admin/api/routes/:id/clients?max=50` | Clients with state, most limited first. Scans at most 5,000 Redis keys with `SCAN`, never `KEYS` |
| `GET /_admin/api/routes/:id/budget?apiKey=<name>` or `?tier=<tier>&client=ip:1.2.3.4` | One client's budget, without spending it |
| `POST /_admin/api/routes/:id/reset` with `{"apiKey": "<name>"}` or `{"tier": "...", "client": "..."}` | Full budget for that client now |

### Temporary overrides: raise a limit, or block a client, until a set time

The other two support answers: "acme is running a one-off backfill, give them
10x for a day" and "something is hammering /api/search, stop it for an hour".
Both used to mean editing the config file, and a limit raised for one incident
tends to stay forever. Since 1.6.0, look the client up in the console and set
a temporary limit (`0` blocks), a duration and a reason. Every override
expires on its own, between 1 minute and 30 days.

<p align="center">
  <img src="docs/admin-overrides.png" alt="Gateway console: a Temporary overrides card listing a block on API key demo partner and a 50 per 60 s limit for IP 127.0.0.1, and the override form under a client lookup" width="100%" />
  <br>
  <em>Screenshot of the real console after the curl session below, with two gateway replicas running.</em>
</p>

Real output, two replicas (`gw-a` on 8081, `gw-b` on 8082) on one Redis, with
`gateway.config.example.json`. The override is set on `gw-a` and the next
request goes to `gw-b`:

```
$ for i in 1 2 3 4 5 6; do curl -s -o /dev/null -w "%{http_code} " localhost:8082/api/search; done
200 200 200 200 200 429
$ curl -s -X PUT localhost:8081/_admin/api/routes/search/overrides -H "Authorization: Bearer $ADMIN_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{"client":"ip:127.0.0.1","limit":50,"durationSeconds":86400,"reason":"partner backfill","resetBudget":true}'
{"replaced":false,"reset":true,"override":{"route":"search","tier":"default","client":"ip:127.0.0.1","label":"IP 127.0.0.1","limit":50,"windowSeconds":60,"blocked":false,"expiresAt":"2026-12-17T20:48:26.221Z",...,"setBy":"gw-a"}}
$ curl -s -o /dev/null -D - localhost:8082/api/search
HTTP/1.1 200 OK
RateLimit-Limit: 50
RateLimit-Remaining: 49
X-RateLimit-Override: expires-in=86400
$ curl -s -X PUT localhost:8081/_admin/api/routes/tb/overrides -H "Authorization: Bearer $ADMIN_TOKEN" \
    -H "Content-Type: application/json" -d '{"apiKey":"demo partner","limit":0,"durationSeconds":3600,"reason":"runaway retry loop"}'
$ curl -s -D - localhost:8082/api/tb -H "X-API-Key: demo-partner"
HTTP/1.1 429 Too Many Requests
X-RateLimit-Override: expires-in=3600
Retry-After: 3600
{"error":"Too Many Requests","message":"This client is temporarily blocked on this route","retryAfterMs":3599989}
```

How it works, and what it costs:

- Overrides live in one Redis hash (`gw:overrides`, one key, so one slot on a
  cluster). Each replica keeps a copy in memory, so the request path does a
  Map lookup and **no extra Redis call**. A blocked client is answered without
  touching Redis at all.
- A change reaches the other replicas by Redis pub/sub: 2.7 ms and 6.8 ms after
  the PUT returned in two test runs on one machine (`test/overrides.test.ts`
  prints it). Every replica also re-reads the hash every
  `OVERRIDES_RECONCILE_SECONDS` (default 30) and on every reconnect, in case a
  notification was missed. That is one `HGETALL` per 30 s per replica, about
  86,000 a month, not the 1.3 million a 2 s poll would cost.
- A raised limit uses the same Redis counter as the normal one, so the client
  keeps what it already spent; `"resetBudget": true` (ticked by default in the
  console) gives a full budget now. When the override expires the client is
  back on its normal limit, with nothing to clean up.
- Overrides survive restarts and config reloads. Each set and remove is a log
  line with the reason. `gateway_rate_limit_overrides_active` (per replica;
  they should agree) and `gateway_override_requests_total{route,kind}` are in
  `/metrics`.
- Limits: at most 1,000 active overrides; on sliding-window routes at most
  10,000 per window (the log keeps one entry per request, about 145 bytes
  each). Overrides are per route; there is no "every route" override yet.

| Endpoint | What it does |
|---|---|
| `GET /_admin/api/overrides` | Every active override, with label, expiry and reason |
| `PUT /_admin/api/routes/:id/overrides` with `{"apiKey": "<name>"}` or `{"tier": "...", "client": "..."}` plus `"limit"`, `"durationSeconds"`, optional `"windowSeconds"`, `"reason"`, `"resetBudget"` | Set or replace one client's override on that route |
| `DELETE /_admin/api/routes/:id/overrides?apiKey=<name>` or `?tier=<tier>&client=ip:1.2.3.4` | Remove it now |

### Issue API keys to customers, change their tier, revoke them

Until 1.7.0 every API key lived in the config file: generate a secret, run
`npm run hash-key`, paste the hash, reload. Fine for five internal clients,
not for a product with sign-ups, and a leaked key stayed valid until someone
edited the file. Now the console's **API keys** card (or the API below) issues
a key, moves it to another tier, or revokes it, and every replica applies the
change within milliseconds.

<p align="center">
  <img src="docs/admin-api-keys.png" alt="Gateway console API keys card: a form to issue a key with name, tier, expiry and note; a green box showing a newly issued gwk_ key once with a Copy button; a table of keys from the config file and issued keys with tier dropdowns and Revoke buttons" width="100%" />
  <br>
  <em>Screenshot of the real console right after issuing a key (a throwaway key on a local Redis).</em>
</p>

List the tiers issued keys may get in the config file with `"apiKeyTiers"`, and
give routes limits for them as usual:

```json
{
  "apiKeyTiers": ["free", "pro"],
  "routes": [
    { "path": "/api/search", "limit": 5, "windowSeconds": 60, "requireApiKey": true,
      "tiers": { "free": { "limit": 10 }, "pro": { "limit": 100 } } }
  ]
}
```

Real output, two replicas (`gw-a` on 8081, `gw-b` on 8082) on one Redis, with
`gateway.config.example.json`. The key is issued on `gw-a` and used on `gw-b`:

```
$ curl -s -X POST localhost:8081/_admin/api/keys -H "Authorization: Bearer $ADMIN_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{"name":"acme-production","tier":"free","expiresInDays":90,"note":"signed up from the pricing page"}'
{"key":"gwk_RVsJf7jCyklnEsHLcGNUVwaHldCXfL4bqlJj",
 "warning":"This is the only time the key is shown. Store it now; the gateway keeps only its SHA-256.",
 "id":"389844a09919b2f5","name":"acme-production","tier":"free","source":"managed",
 "expiresAt":"2027-03-17T12:47:35.221Z","createdBy":"gw-a","note":"signed up from the pricing page",...}
$ curl -s -o /dev/null -D - localhost:8082/api/search/q -H "X-API-Key: gwk_RVsJf7jCyklnEsHLcGNUVwaHldCXfL4bqlJj"
HTTP/1.1 200 OK
RateLimit-Limit: 10
X-RateLimit-Tier: free
$ curl -s -X PATCH localhost:8081/_admin/api/keys/389844a09919b2f5 -H "Authorization: Bearer $ADMIN_TOKEN" \
    -H "Content-Type: application/json" -d '{"tier":"pro"}'
$ curl -s -o /dev/null -D - localhost:8082/api/search/q -H "X-API-Key: gwk_RVsJf7jCyklnEsHLcGNUVwaHldCXfL4bqlJj"
HTTP/1.1 200 OK
RateLimit-Limit: 100
X-RateLimit-Tier: pro
```

And in `gw-a`'s log (the key itself is never logged):

```
[admin] api key issued: name="acme-production" id=389844a09919b2f5 tier=free expires in 90d
[admin] api key updated: id=389844a09919b2f5 name="acme-production" tier free -> pro
```

How it works, and what it costs:

- **The plaintext key exists once**, in the response to the call that created
  it. Redis, the logs, the key list and every other response hold only its
  SHA-256 (or the first 16 hex characters as the key's public `id`). Lose a
  key and you issue a new one.
- **Keys look like `gwk_` plus 36 base62 characters**: 30 random (about 178
  bits) and a 6-character CRC32 checksum. The prefix makes a leaked key easy to
  spot and grep for, and the checksum tells a real key from a typo without a
  lookup. The same idea as GitHub's `ghp_` tokens.
- **No Redis call per request.** Keys live in one Redis hash (`gw:apikeys`, one
  slot on a cluster); each replica keeps them in memory and checks a key with
  the same SHA-256 plus Map lookup it uses for config-file keys (about 1 us,
  measured). Changes reach the other replicas by pub/sub: a new key was
  accepted on `gw-b` 4.2 to 8.5 ms after the create call returned, and refused
  3.6 to 6.4 ms after the revoke returned (3 runs, one machine, each including
  one HTTP request).
- **Cheap safety net.** Every `OVERRIDES_RECONCILE_SECONDS` (default 30) each
  replica reads one counter (`HGET gw:apikeys _v`) and re-reads the whole hash
  only if it changed. 1,000 keys are about 240 KB in Redis (`MEMORY USAGE`,
  Redis 7.0.15), so the counter keeps that off the wire every 30 s.
- **Expiry and tiers.** A key can expire after 1 to 3,650 days; an expired key
  is refused like an unknown one, with nothing to clean up. Moving a key to a
  new tier starts it on that tier's limits at once (tiers have separate
  counters). `default` means each route's own limit. Keys from the config file
  keep working and are listed read-only; names must be unique across both.
- At most 10,000 issued keys. `gateway_api_keys_managed` in `/metrics` shows
  how many each replica holds (they should agree).
- If Redis is unreachable when a replica **starts**, it knows no issued keys
  until Redis is back, so `requireApiKey` routes answer 401 to them for that
  time. A replica that was already running keeps its last copy through an
  outage.

| Endpoint | What it does |
|---|---|
| `GET /_admin/api/keys` | Every key the gateway accepts (config file and issued), tiers you can issue on, count |
| `POST /_admin/api/keys` with `{"name": "...", "tier": "pro", "expiresInDays": 90, "note": "..."}` | Issue a key; the response is the only place the plaintext appears (201) |
| `PATCH /_admin/api/keys/:id` with `{"tier": "..."}`, `{"name": "..."}` or `{"note": "..."}` | Change an issued key |
| `DELETE /_admin/api/keys/:id` | Revoke it on every replica now |

Safety: with no `ADMIN_TOKEN` the console does not exist (`/_admin` is a 404).
The token is compared in constant time and is never put in a cookie, so other
sites cannot make a browser use it. The page runs under a strict
Content-Security-Policy with no inline script and cannot be framed. Wrong tokens
are counted in `gateway_admin_requests_total{result="unauthorized"}`; alert on
it. Put `/_admin` behind your VPN or load balancer rules as well if you can.

Since 1.4.0 the gateway stores the SHA-256 of an API key in Redis, not the key
itself, so `redis-cli --scan` no longer shows customers' keys. Counters for
API-key clients start fresh once when you upgrade.

## Run it on Redis Cluster (ElastiCache, Memorystore, your own)

Managed Redis often comes in cluster mode, where keys are spread over several
masters by hash slot. Give the gateway the cluster's seed nodes (or its
configuration endpoint) and it uses a cluster client:

```bash
REDIS_CLUSTER_NODES=10.0.0.11:6379,10.0.0.12:6379,10.0.0.13:6379 npm start
# TLS and a password, e.g. ElastiCache with cluster mode and in-transit encryption on:
REDIS_CLUSTER_NODES=rediss://default:$REDIS_PASSWORD@clustercfg.my-cluster.xxxxxx.cache.amazonaws.com:6379 npm start
```

Try it locally with a throwaway 3-master cluster (local `redis-server`, or Docker):

```
$ sh scripts/start-redis-cluster.sh
Redis Cluster ready: REDIS_CLUSTER_NODES=127.0.0.1:7000,127.0.0.1:7001,127.0.0.1:7002
$ REDIS_CLUSTER_NODES=127.0.0.1:7000 npm run dev
[redis] connected to Redis Cluster (3 masters) via redis cluster seeds 127.0.0.1:7000
$ curl -s localhost:8080/ready
{"ready":true,"instance":"local","redis":"ready (cluster, 3 masters)","enforcing":true,"draining":false}
```

What works the same on a cluster: every algorithm (each Lua script touches one
key, so one slot), tiers, per-user limits, shadow mode, and the `/_admin`
console. The console's reads are grouped per master instead of one pipeline
(a pipeline or `MGET` across slots is refused on a cluster), and listing
clients walks every master with `SCAN`, still capped at 5,000 keys in total.

**Why this matters: the old failure was silent.** Before 1.5.0, pointing
`REDIS_URL` at one node of a cluster connected fine and `/ready` said 200, but
every key owned by another node got `MOVED` back, and the limiter failed open
on it. On a local 3-master cluster, 4 of 6 API keys were never limited. Now a
gateway whose `REDIS_URL` is a cluster node logs why and reports not ready:

```
[redis] REDIS_URL points at a Redis Cluster node. Requests for keys on other nodes would fail with MOVED and be let through unlimited. Set REDIS_CLUSTER_NODES to the cluster's nodes (or its configuration endpoint) instead. Until then this instance reports not ready.
$ curl -s localhost:8080/ready
{"ready":false,...,"redis":"misconfigured: REDIS_URL is a cluster node, set REDIS_CLUSTER_NODES","enforcing":false,...}
```

When a master dies, its clients fail open fast (or are rejected on fail-closed
routes), the same as a standalone outage. Measured locally with one of 3
masters killed and no replicas: about 165 ms per affected request, then about
165 ms for every request once Redis declared the whole cluster down (its
default when slots are uncovered). Run replicas in production so a failover
replaces the master instead.

Settings: `REDIS_CLUSTER_NODES` takes `host:port` or `redis://` / `rediss://`
URLs, comma separated; all must agree on TLS and credentials, and only
database 0 exists in a cluster. With `rediss://` the gateway skips its own DNS
lookup so certificates are checked against the hostname, the fix the
[ioredis README](https://github.com/redis/ioredis#special-note-aws-elasticache-clusters-with-tls)
gives for ElastiCache with TLS. Logs never print the password (`REDIS_URL`
passwords used to appear in the "connected" line; that is fixed too).

## The problem

Every rate limiter tutorial shows you a single in-memory counter: a request comes in,
you check a number, you increment it. That works exactly once — on a single process.
The moment you run two instances of the gateway behind a load balancer (which is the
normal, expected shape of "a gateway" in production), each instance has its own
independent copy of that counter. A client that's supposed to be capped at 20
requests per 10 seconds gets 20 *per instance* — 60 requests if there are three
instances, without ever technically exceeding what any single instance "saw." The bug
isn't in the counting logic; it's in where the counter lives.

The fix is to move the counter somewhere every instance shares — Redis — and to make
each check-and-increment a single atomic operation there, so concurrent requests from
different gateway instances can never race each other into an inconsistent count.

## Architecture

```
 Incoming request (X-API-Key: abc123)
            │
            ▼
 ┌─────────────────────────────┐
 │  Gateway instance (any one)  │
 │  1. Extract key from header  │
 │  2. Run rate-limit Lua script │───────▶ Redis (atomic INCR/HMSET/
 │     atomically on Redis      │          ZADD via EVALSHA — every
 │  3. Allow → proxy to upstream │         gateway instance evaluates
 │     Deny  → 429 + Retry-After│          the SAME script against the
 └──────────────┬───────────────┘         SAME keys, so state is
                │                          consistent no matter which
                ▼                          instance handled the request)
        Mock upstream service
        (stand-in for "the real backend")

 Prometheus scrapes /metrics on every instance ──▶ Grafana dashboard
```

Three algorithms are implemented and mounted **simultaneously**, each behind its own
path prefix, all enforcing the identical configured limit:

| Route | Algorithm | Redis structure |
|---|---|---|
| `/api/tb/*` | Token bucket | Hash: `{tokens, last_refill_ts}` |
| `/api/sw/*` | Sliding window log | Sorted set: member per request, scored by timestamp |
| `/api/fw/*` | Fixed window counter | Simple integer, keyed by `{apiKey}:{windowBucket}` |

Mounting all three at once — instead of picking one — is deliberate: it means the
exact same load-test traffic pattern can hit all three back to back and produce a
real, apples-to-apples comparison instead of three separate, hard-to-compare runs.

## Tech stack

| Layer | Choice |
|---|---|
| Gateway | Node.js + TypeScript + Express |
| Rate limit store | Redis, atomic counters via Lua scripts (`EVALSHA`, cached automatically by `ioredis`'s `defineCommand`) |
| Algorithms | Token bucket, sliding window log, fixed window counter — all three, benchmarked against each other |
| Routing/proxy | `http-proxy-middleware` (Node's `http` under the hood, same idea as `httputil.ReverseProxy`) |
| Observability | `prom-client` exposing per-algorithm request counts, a limiter-check histogram *and* a separate end-to-end histogram, plus fail-open and upstream-error counters; Prometheus + a Grafana dashboard provisioned from this repo |
| Load testing | k6, with a custom scenario per algorithm sharing a small API-key pool to force real contention |
| Deployment | Docker Compose locally (two gateway replicas + Redis + mock upstream + Prometheus + Grafana); Render in production |

## The hardest decisions

### 1. Atomicity is the entire project — everything else is plumbing

The failure mode this project exists to prevent: gateway instance A does `GET
counter` (reads 19), gateway instance B does `GET counter` (also reads 19, a moment
later but before A writes back), both decide "19 < 20, allow it," both do `SET
counter 20`. Two requests just got allowed on what should have been the 20th and
last slot — the classic **check-then-act race condition**, and it happens *between*
two separate machines, so no amount of in-process locking fixes it.

The fix isn't "use a fancier data structure" — it's moving the entire
read-decide-write sequence into a single Lua script that Redis runs to completion,
uninterrupted, before processing any other command (including another invocation of
the same script from a different gateway instance). See `src/scripts/tokenBucket.lua`
— the comment at the top of that file spells out exactly why the naive version
breaks. `scripts/multi-instance-test.mjs` proves the fix: it spins up two real
gateway processes on different ports sharing one Redis, fires 3x the configured limit
worth of requests alternating between them with the same API key, and asserts the
total allowed across *both instances combined* equals the limit — not double it.
That test passing is the actual deliverable of this project; everything else is
scaffolding around it.

### 2. Fixed window's boundary burst isn't a bug — it's a documented, measured trade-off

Fixed window counters reset on a clock boundary (e.g., every 10 seconds, on the
10-second mark). A client can send `limit` requests in the last millisecond of one
window and another `limit` in the first millisecond of the next — two allowed bursts,
milliseconds apart, adding up to 2x the intended rate over that span. This is a
known, named weakness of the algorithm, not an implementation bug, and I didn't want
to just assert that in a comment — `scripts/boundary-burst-test.mjs` reproduces it on
purpose: it aligns requests to land right at a real window boundary, fires a full
`limit` batch on each side of it, and measures the result. On my machine: **fixed
window allowed 10 requests against a configured limit of 5** (exactly the 2x burst),
while **sliding window log, given the identical timing pattern, correctly held at 5**
— because it has no fixed boundary to exploit; it always looks back exactly `window`
milliseconds from *now*. That's the actual trade-off, measured, not just described.

The cost sliding window pays for that correctness: memory. It stores one sorted-set
entry per request in the trailing window, vs. fixed window's single integer. For a
high-limit, high-traffic key, that's a real difference worth knowing before picking
one in an interview — "sliding window is strictly better" isn't the right answer;
"sliding window is more correct at the boundary but costs O(requests-in-window)
memory instead of O(1)" is.

### 3. Fail open, not closed — and "fail open" is a latency claim, not just a status code

If the rate-limit check can't reach Redis, the gateway logs the error and lets the
request through rather than returning a 500 (see `rateLimitMiddleware.ts`). The
reasoning: a rate limiter that's temporarily too permissive is a minor, self-correcting
problem, while a gateway that takes its *entire upstream* down because its rate-limit
dependency sneezed is a much bigger incident, and defeats half the purpose of putting a
gateway in front of the backend at all.

The part worth spelling out is that I originally got this wrong while believing I'd got
it right. The `try/catch` was there and the fallback was correct, but the ioredis client
was constructed with defaults — and ioredis defaults to `enableOfflineQueue: true` and
`maxRetriesPerRequest: 20`. Those two settings mean that while Redis is unreachable,
commands don't fail: they get parked in an in-memory queue and dragged across twenty
reconnect attempts before the promise ever rejects. The `catch` block was correct and
almost never ran in time. Pointing a gateway at a dead Redis and timing individual
requests:

```
status=200  time=7.09s
status=200  time=2.50s
status=000  time=30.00s    ← client gave up first
```

Every one of those technically failed open. All of them were useless. A gateway adding
seconds of latency to every request is down, whatever status code it eventually returns —
and worse than an honest 500, because it's down while looking healthy. **Failing open is
a latency claim, not just a status-code claim**, and it needs the client configured to
reject fast (`enableOfflineQueue: false`, `maxRetriesPerRequest: 1`) plus a
`commandTimeout` to cover the other case — a Redis that's up but slow, where no amount of
connection handling helps. Same experiment after the fix:

```
p50 2.3ms   p95 4.0ms   max 8.8ms   (20/20 served)
```

`scripts/redis-outage-test.mjs` is that experiment, automated and run in CI, so the
regression can't come back quietly. It also asserts two things I'd consider part of the
same decision:

- **The fail-open is counted.** `gateway_requests_total{outcome="failed_open"}` and
  `gateway_limiter_errors_total{reason="timeout"|"unavailable"}`. An *uncounted*
  fail-open is arguably worse than a hard failure — the gateway silently stops enforcing
  limits and every dashboard stays green. Responses also carry
  `X-RateLimit-Enforced: false` so the client knows it wasn't actually limited.
- **`/health` and `/ready` disagree, on purpose.** Liveness stays 200 during a Redis
  outage (if it didn't, the orchestrator would restart every replica over a dependency
  the gateway is specifically built to survive) while readiness returns 503 (the gateway
  isn't enforcing anything, and shouldn't claim it is).

Fail-open is still a real trade-off, not a free choice — a login endpoint might
reasonably want the opposite, rejecting rather than risking unlimited unauthenticated
traffic during an outage. Worth stating which one you picked and why, rather than letting
it be an accident.

### 4. Measuring the limit check and measuring the request are different questions

The gateway used to record its latency histogram before calling `next()`, which meant the
number labelled "end-to-end duration including the proxy hop" contained no proxy hop at
all — just the Redis round-trip. It isn't that the number was wrong; it's that it was
answering a different question than its name claimed, which is the kind of metric that
survives review precisely because nobody re-derives what it measures.

There are two questions here and they deserve two histograms:

| | token bucket | sliding window | fixed window |
|---|---|---|---|
| `gateway_limiter_check_duration_seconds` (Redis round-trip) | 1.02ms | 0.59ms | 0.54ms |
| `gateway_request_duration_seconds` (observed on response finish) | 5.91ms | 3.44ms | 3.37ms |
| difference — the upstream's contribution | 4.89ms | 2.85ms | 2.83ms |

*(means over allowed requests, from the k6 run below.)*

The first column is the only one the gateway is accountable for, and the right number for
comparing algorithms against each other. The second is what a client actually experiences.
Reporting the first as if it were the second makes the gateway look ~5x faster than it is.

### 5. The gateway needs protecting from the things it's protecting

A gateway sits between two parties it doesn't control, and it was trusting both of them
more than it should have. Three separate versions of the same mistake, each found by
pointing something hostile at a running instance rather than by reading the code:

**A hung upstream held gateway sockets forever.** Not a *slow* upstream — one that
accepts the connection and then never answers, which is what a saturated backend
actually looks like. There was no `proxyTimeout`, so the gateway waited indefinitely;
in the measurement the client gave up first, at 25 seconds. The component whose entire
purpose is protecting the backend had no protection *from* the backend, and would
exhaust its own connections on behalf of a service already failing. Now bounded by
`UPSTREAM_TIMEOUT_MS`, returning a counted 504 in ~1s.

Worth noting the shape of that fix, because the obvious version is wrong: setting
http-proxy-middleware's `timeout` alongside `proxyTimeout` made it *worse*. `timeout`
applies to the incoming socket, and it fired first and destroyed the connection without
ever reaching the error handler — the client got a dead socket instead of a 504, and
nothing was logged or counted. Slow clients and slow upstreams are different problems;
only one of them is what this deadline is for.

**Clients could dictate Redis key size.** The API key header goes straight into the Redis
key, with no bound on its length. A 7,000-character header produced a 7,018-byte Redis
key, and was accepted — every distinct value buying another one. A rate limiter, of all
things, turned into a memory amplifier aimed at the store it depends on. Key material is
now capped at 128 characters, with anything longer hashed: bounded, but still a stable
per-client bucket, so an unusual-but-legitimate key is limited consistently instead of
being handed a fresh bucket per request. Ordinary keys stay readable — hashing everything
would make every key in Redis opaque to debug for no added safety.

**Readiness was reporting the wrong thing during a deploy.** `/ready` correctly flipped to
503 on SIGTERM — and then `server.close()` ran immediately, so health checks got a
connection refusal rather than that 503. The load balancer learned the instance was going
away by failing a real request instead of by failing a probe, which is the exact
client-visible error the probe exists to prevent. `READINESS_DRAIN_MS` now keeps the
listener open, still serving traffic, while reporting not-ready — verified as 503 on
`/ready` and 200 on live requests, simultaneously.

One thing I expected to find here and didn't: keep-alive connections blocking graceful
shutdown, which is a real bug in this pattern on older Node. Node 19 changed
`server.close()` to drop idle connections, and a direct test confirmed a held-open
keep-alive socket doesn't delay exit on Node 22. Left alone rather than "fixed."

## Verifying it yourself

180 tests run on every push (164 against one Redis, 16 against a real 3-master Redis Cluster). The limiter tests cover each algorithm's boundaries, plus an atomicity
test that fires 50 simultaneous checks at one key and asserts exactly `limit` get
through (a read-decide-write implementation passes every sequential test and fails that
one). They run against a real Redis rather than a mock, because the logic under test
lives inside Lua that Redis executes — a fake client would only be asserting against a
reimplementation of the thing being tested.

```bash
npm test                       # limiters, HTTP contract, route config, tiers, fail modes, live reload, shadow mode
```

Then five scripts exercise the actual running gateway, each spinning up its own
throwaway gateway/upstream processes on dedicated ports so a run can't collide with
anything else you have going:

```bash
npm run test:multi-instance    # two gateway instances, one Redis: proves the shared limit holds
npm run test:boundary-burst    # measures fixed window's boundary burst vs sliding window's lack of one
npm run test:redis-outage      # kills Redis: proves fail-open is fast, counted, and visible in /ready
npm run test:hot-reload        # SIGHUPs a real gateway 3 times under load: 0 failed requests, broken config refused
npm run test:jwks              # local IdP via OIDC discovery: key rotation, fake kids, IdP down = 503
```

And on a real Redis Cluster (start one with `sh scripts/start-redis-cluster.sh`):

```bash
export REDIS_CLUSTER_NODES=127.0.0.1:7000,127.0.0.1:7001,127.0.0.1:7002
npm run test:cluster           # all three limiters, cross-slot reads, SCAN on every master, console, guard
npm run test:cluster-gateway   # 2 real gateways, 12 clients x 3 algorithms: exactly the limit each, 0 failed open
```

And the k6 load test, which needs a gateway actually running first:

```bash
npm run dev &          # gateway on :8080
npm run mock-upstream & # upstream on :9000
k6 run loadtest/compare-algorithms.js
```

Real numbers from a local run (limit=5/10s, 10 VUs per algorithm for 20s each, 5
shared API keys to force contention): **195 requests allowed, 10,928 correctly
rejected, 0% failure rate** (every response was a valid 200 or 429 — the 429s are the
rate limiter working, not the gateway breaking), client-observed p95 4.5ms. The
server-side split behind that number is in decision #4 above.

Everything here runs in CI on every push, against a real Redis service container and a
3-master Redis Cluster started in the same job.

## Running locally

Requires Redis (`brew install redis && brew services start redis`, or `docker compose
up -d redis`).

```bash
cp .env.example .env
npm install
npm run mock-upstream    # terminal 1 — the backend being protected, on :9000
npm run dev               # terminal 2 — the gateway, on :8080

curl -i http://localhost:8080/api/tb/hello -H "X-API-Key: demo"   # token bucket
curl -i http://localhost:8080/api/sw/hello -H "X-API-Key: demo"   # sliding window
curl -i http://localhost:8080/api/fw/hello -H "X-API-Key: demo"   # fixed window

curl http://localhost:8080/health     # liveness — 200 even if Redis is down
curl http://localhost:8080/ready      # readiness — 503 when limits aren't being enforced
curl http://localhost:8080/metrics    # Prometheus format
```

Every rate-limited response carries enough for a client to behave well without guessing,
in both the IETF draft spelling and the de-facto `X-` one:

```
RateLimit-Limit: 20        # what you get
RateLimit-Remaining: 17    # what's left right now
RateLimit-Reset: 8         # seconds until your full budget is back
Retry-After: 3             # (429s only) seconds until this request would succeed
```

`Reset` and `Retry-After` answer different questions and are deliberately not the same
number: a client one token short can retry long before its whole budget returns. For the
sliding window that retry time comes from when the *oldest* logged request ages out —
returning the full window instead, the obvious shortcut, tells every client to wait the
maximum even when it was a millisecond from a free slot.

## What I'd change at 10x scale

- **Keys live in a file.** Reload makes changing them cheap, but past a few
  thousand customers keys belong in a store (Redis or a database) with the
  file kept for routes.
- **JWT public keys come from files.** Fine for one identity provider and a
  rotation a year; with frequent rotation the gateway should fetch and cache the
  issuer's JWKS URL itself instead of waiting for a file swap and a reload.
- **No distributed tracing.** Prometheus metrics show *that* the gateway is
  rejecting a spike, not which upstream call chain triggered it. Wiring in
  OpenTelemetry (same pattern as the event-driven order system project) would close
  that gap.
- **Cluster failover is tested only by hand.** Redis Cluster is supported and
  proven in CI (limits, console, misconfiguration guard on a real 3-master
  cluster), but master failover with replicas has only been measured locally
  without replicas. Each Lua script must keep touching exactly one key to
  stay cluster-safe; `test:cluster` would catch a script that stops doing so.

## Deployment

**How it's deployed:** two separate Render free web services — `rate-limiter-gateway`
and `rate-limiter-mock-upstream` — both deployed from this repo's `main` branch, plus
a shared free-tier Redis instance (reused from another one of my projects; its key
namespace here — `tb:*`/`sw:*`/`fw:*` — doesn't collide with anything else using that
instance). `RATE_LIMIT`, `RATE_WINDOW_SECONDS`, `REDIS_URL`, `UPSTREAM_URL` are set as
Render environment variables — see `.env.example` for the full list.

**One deployment setting that's a correctness bug if you skip it:** `TRUST_PROXY`. The
limiter falls back to keying on client IP when no API key is present, and behind a load
balancer the socket's remote address is the *balancer's* IP for every single client —
so with the default setting every anonymous caller in the world shares one bucket. Set it
to the number of proxy hops in front of the gateway (`1` on Render). Not to `true`: that
trusts the whole `X-Forwarded-For` chain, which lets a client prepend a fake address and
mint itself a fresh bucket per request.

**`READINESS_DRAIN_MS` is the other deployment-shaped one** — it defaults to 0 so local
runs exit instantly, which is the wrong value behind a load balancer. Set it to at least
twice the health-check interval so the balancer sees `/ready` return 503 and stops
routing before the socket closes (see decision #5).

**Known trade-off of the free-tier deployment:** Render's free web services spin down
after 15 minutes idle; the first request after that takes ~30-50s to cold-start. If
the curl command above hangs for a bit on your first try, that's why — not a bug.
The gateway's own rate limiting is unaffected either way, since it's enforced in
Redis, not in the gateway process's memory.

**To deploy your own copy:** provision Redis, deploy `src/mockUpstream.ts` (or your
own real backend) as one service, deploy the gateway as a second long-lived Node
process pointed at it via `UPSTREAM_URL`, and you're done — no database, no
migrations, just the one Redis dependency.

**Locally**, `docker-compose.yml` runs the full picture: two gateway replicas
(`gateway-a`, `gateway-b`) sharing one Redis, a mock upstream, Prometheus scraping
both replicas, and Grafana on top — `docker compose up` reproduces the multi-instance
story from decision #1 as an actual running system, not just a test script.

Grafana's datasource and dashboard are provisioned from `grafana/` in this repo, so
<http://localhost:3000> opens straight onto a populated dashboard rather than an empty
instance asking you to wire one up by hand. It leads with the number that's easy to miss
otherwise — requests currently being served *unenforced* because the limiter can't reach
Redis — alongside the per-algorithm decision rates and the two latency histograms from
decision #4.

## License

MIT
