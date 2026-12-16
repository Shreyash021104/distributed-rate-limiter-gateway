# LAUNCH.md: drafts for launching distributed-rate-limiter-gateway

**Everything below is a DRAFT.** Shreyash rewrites every post in his own words
before publishing anything. Nothing here has been posted anywhere.

**AI label:** these drafts were prepared with AI assistance. Follow any platform
rule that asks for an AI-assisted label (for example X's "Made with AI" label)
and each community's own rules on AI-written posts.

**Before launching:** publish the tagged release (see COMPANY.md, Open
decisions) so readers can pull a versioned image, and set the GitHub topics.

## Raw facts (verified from code, tests and runs in this repo)

Use only these. Do not add numbers that are not here.

- Three algorithms (token bucket, sliding window log, fixed window), each one
  Redis Lua script, so a check is one EVALSHA and atomic across instances.
- CI runs 164 unit and integration tests against a real Redis and 16 against
  a real 3-master Redis Cluster, plus six scripts against real gateway
  processes: two instances sharing one limit, fixed-window boundary burst,
  Redis outage, live reload under load, JWKS key rotation, and two gateways on
  a Redis Cluster.
- Redis Cluster (2026-12-16 meeting): before 1.5.0, pointing `REDIS_URL` at a
  cluster node left 4 of 6 test clients unlimited while `/ready` said 200.
  Now `REDIS_CLUSTER_NODES` works (12 clients x 3 algorithms held to exactly
  the limit, 0 failed open) and a mis-pointed `REDIS_URL` reports not ready.
  A good "what broke" story for the posts.
- Boundary burst, measured by `npm run test:boundary-burst`: fixed window let
  10 through against a limit of 5; sliding window held at 5.
- Redis outage, measured by `npm run test:redis-outage` (2026-12-14 meeting):
  20 of 20 requests served, p95 16 ms, every one counted as `failed_open`.
- Live reload: 367 requests during 3 reloads, 0 failed (2026-12-14 meeting).
- Per-user limits by a verified JWT claim; keys from the IdP by OIDC discovery
  or a JWKS URL; rotation picked up on the next request with one refetch;
  30 tokens with made-up kids caused at most 1 fetch (`npm run test:jwks`).
- JWT verify cost, one core, Node 22: HS256 7 µs, RS256 31 µs, ES256 88 µs
  first time; about 0.2 µs for a repeat of a cached token.
- Redis memory per client key (MEMORY USAGE, Redis 7.0.15): token bucket
  152 B; sliding window 145,024 B at limit 1000.
- No new runtime dependency for JWT or JWKS (node:crypto and global fetch).
- MIT license.

**Limitations to admit:** no published release yet; Redis Cluster not tested;
no revocation check; config is one JSON file (no admin API, no key store);
0 users so far.

## Show HN

Rule to follow (https://news.ycombinator.com/showhn.html): "Show HN is for
something you've made that other people can play with." Also: "Please don't
ask friends to upvote or comment." and "The project must be something you've
worked on personally and which you're around to discuss."

- **Raw facts:** see above. Lead with the multi-instance proof and the
  boundary-burst numbers.
- **Angle:** a rate limiter that is correct with 3 replicas, not just 1, and
  shows you the proof in CI.
- **Rough draft (title):** Show HN: A rate-limiting gateway that stays correct across replicas (Node, Redis Lua)
- **Rough draft (text):**
  > Most framework rate limiters keep counters in memory, so 3 replicas quietly
  > means 3x the limit. I built a small gateway that keeps the count in Redis
  > with one Lua script per check, and CI runs two instances against one Redis
  > to prove the shared limit holds. Routes, tiers and per-user limits (by a
  > verified JWT claim, keys pulled from your IdP's JWKS) live in one JSON file
  > you can reload live, or try in shadow mode first. Fixed window let 10
  > through against a limit of 5 at the boundary in my test, so I left it in
  > as a documented trade-off. Not tested on Redis Cluster yet.
- **Add one thing only you know:** why you built this / what broke / what you learned.

## Reddit: r/selfhosted

Rules checked (stored copy of the r/selfhosted rules wiki,
https://axebps-redlib.hf.space/r/selfhosted/wiki/rules, date of copy unknown;
re-check on reddit.com before posting): "The act of promoting a service alone
is not shilling." It asks you to "Announce your affiliation with the product"
and warns "POST-and-runs do not do well here". Rule 5: "any content that is
posted to the subreddit must involve a self-hosted application."

- **Raw facts:** self-hosted, MIT, `docker compose up` with no account, only
  cost is your Redis.
- **Angle:** per-route and per-user limits for your own API without running
  Kong or a hosted gateway.
- **Rough draft:**
  > I made this (disclosure: it's my project). It's a small gateway you put in
  > front of your API to rate limit per route, per API key or per logged-in
  > user. `docker compose up` gives you two instances, Redis, Prometheus and
  > Grafana, no account needed. Limits live in one JSON file and reload
  > without a restart. No release tagged yet and no Redis Cluster testing, so
  > I'd love to hear what breaks.
- **Add one thing only you know:** why you built this / what broke / what you learned.

## Reddit: r/javascript

Rule found (only on a directory page that quotes the subreddit's blurb,
https://thehiveindex.com/communities/r-node/, compiled 2026-11-28; NOT checked
on reddit.com, verify first): "Please keep self promotion to a
minimum/reasonable level." r/node's own rules could not be verified in this
run; check its sidebar before considering it.

- **Raw facts:** TypeScript, Express 5, ioredis; JWT and JWKS verification in
  about 580 lines (comments included) of node:crypto and fetch, no library.
- **Angle:** a readable reference for doing JWT/JWKS verification and
  distributed limits right, without a framework.
- **Rough draft:**
  > Wrote a rate-limiting gateway in TypeScript and ended up writing JWT and
  > JWKS verification on node:crypto instead of pulling in a library. It
  > refuses alg none and algorithm confusion, picks keys by kid, and refetches
  > the JWKS at most once per 30s for unknown kids. ES256 verify was 88 µs on
  > my machine, so it caches verified tokens. Happy to hear where it's wrong.
- **Add one thing only you know:** why you built this / what broke / what you learned.

## X (under 280 characters)

- **Raw facts:** fixed window 10 through vs limit 5; sliding window held 5.
- **Angle:** the boundary burst is real and easy to measure.
- **Rough draft (223 chars):**
  > Measured my rate limiter at a window boundary: fixed window let 10 requests
  > through against a limit of 5. Sliding window held at 5. Kept both, wrote
  > down the trade-off, and the test runs in CI. Gateway is open source (MIT).
- **Add one thing only you know:** why you built this / what broke / what you learned.

## LinkedIn

- **Raw facts:** multi-instance proof in CI, fail-open measured (20/20 served,
  p95 16 ms during a Redis outage), per-user limits with IdP keys.
- **Angle:** what "correct" means for a rate limiter once you have replicas.
- **Rough draft:**
  > I've been building a rate-limiting API gateway as a portfolio project. The
  > part that took longest wasn't the algorithms, it was proving they hold with
  > more than one instance and deciding what happens when Redis is down. In my
  > outage test 20 of 20 requests were still served with p95 16 ms, and every
  > one is counted so it shows up on a dashboard. It doesn't support Redis
  > Cluster yet. Repo link in the comments.
- **Add one thing only you know:** why you built this / what broke / what you learned.

## Awesome lists (check each list's contribution rules first)

- sindresorhus/awesome-nodejs: section **Security** (it lists
  rate-limiter-flexible there) or **Miscellaneous** under Packages (it lists
  Bottleneck). Source: https://awesome.ecosyste.ms/lists/sindresorhus%2Fawesome-nodejs
  (stored copy). That list usually expects some adoption first; a release and
  real users come before submitting.
