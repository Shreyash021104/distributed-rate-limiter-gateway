// End-to-end tests for config-driven routing, run in-process: the real
// gateway app (routing, limiting against a real Redis, proxying) in front of
// a real HTTP upstream on a random port. What's under test is the behaviour
// a user configures: separate budgets per route, bigger budgets per tier,
// required keys, and fail-closed routes during a Redis outage.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { Redis } from "ioredis";
import { parseConfig } from "../src/config.js";
import { createGateway } from "../src/gateway.js";
import { hashApiKey } from "../src/policy.js";
import { closeRedis } from "../src/redis.js";

const run = `${process.pid}-${Date.now()}`.slice(-10);
const PRO_KEY = `pro-key-${run}`;

const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { maxRetriesPerRequest: 1 });

// A client pointed at a port nothing listens on, configured like the app's
// own client (reject immediately instead of queueing), so every limiter
// check fails fast: a Redis outage, on demand.
const deadRedis = new Redis("redis://127.0.0.1:1", {
  enableOfflineQueue: false,
  maxRetriesPerRequest: 0,
  retryStrategy: () => null,
});
deadRedis.on("error", () => {});

const servers: http.Server[] = [];
async function listen(app: express.Express): Promise<string> {
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

let upstreamUrl: string;
let gatewayUrl: string;
let deadGatewayUrl: string;

before(async () => {
  const upstream = express();
  upstream.use((req, res) => res.json({ path: req.url }));
  upstreamUrl = await listen(upstream);

  const config = parseConfig(
    {
      defaults: { upstream: upstreamUrl, limit: 3, windowSeconds: 60 },
      routes: [
        { id: `search-${run}`, path: "/api/search", algorithm: "sliding-window", limit: 2, tiers: { pro: { limit: 5 } } },
        { id: `api-${run}`, path: "/api", algorithm: "fixed-window" },
        { id: `partner-${run}`, path: "/partner", algorithm: "token-bucket", requireApiKey: true, stripPrefix: false },
      ],
      apiKeys: [{ name: "pro customer", sha256: hashApiKey(PRO_KEY), tier: "pro" }],
    },
    { upstream: upstreamUrl, limit: 3, windowSeconds: 60 }
  );
  gatewayUrl = await listen(
    createGateway({
      config,
      instanceId: "test",
      trustProxy: false,
      upstreamTimeoutMs: 2000,
      redis,
      isRedisReady: () => true,
      redisStatus: () => "ready",
      isShuttingDown: () => false,
    })
  );

  const outageConfig = parseConfig(
    {
      defaults: { upstream: upstreamUrl },
      routes: [
        { id: "login", path: "/auth/login", failMode: "closed" },
        { id: "public", path: "/public", failMode: "open" },
      ],
    },
    { upstream: upstreamUrl, limit: 3, windowSeconds: 60 }
  );
  deadGatewayUrl = await listen(
    createGateway({
      config: outageConfig,
      instanceId: "test-outage",
      trustProxy: false,
      upstreamTimeoutMs: 2000,
      redis: deadRedis,
      isRedisReady: () => false,
      redisStatus: () => "end",
      isShuttingDown: () => false,
    })
  );
});

after(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  await redis.quit();
  deadRedis.disconnect();
  await closeRedis();
});

async function statuses(url: string, n: number, headers: Record<string, string> = {}): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push((await fetch(url, { headers })).status);
  return out;
}

describe("per-route limits", () => {
  it("applies each route's own limit", async () => {
    const key = { "X-API-Key": `anon-a-${run}` };
    assert.deepEqual(await statuses(`${gatewayUrl}/api/search/q`, 3, key), [200, 200, 429]);
    assert.deepEqual(await statuses(`${gatewayUrl}/api/orders`, 4, key), [200, 200, 200, 429]);
  });

  it("gives routes separate budgets, so a burst on one does not spend another's", async () => {
    const key = { "X-API-Key": `anon-b-${run}` };
    await statuses(`${gatewayUrl}/api/search/q`, 3, key);
    const orders = await fetch(`${gatewayUrl}/api/orders`, { headers: key });
    assert.equal(orders.status, 200, "/api/orders must not be limited by /api/search's exhausted budget");
  });

  it("matches the longest prefix regardless of config order", async () => {
    const res = await fetch(`${gatewayUrl}/api/search/q`, { headers: { "X-API-Key": `anon-c-${run}` } });
    assert.equal(res.headers.get("ratelimit-limit"), "2", "/api/search's limit, not /api's");
    assert.equal(res.headers.get("x-ratelimit-algorithm"), "sliding-window");
  });

  it("returns a JSON 404 for paths no route covers", async () => {
    const res = await fetch(`${gatewayUrl}/nothing-here`);
    assert.equal(res.status, 404);
    assert.match(((await res.json()) as { message: string }).message, /No route configured/);
  });
});

describe("API key tiers", () => {
  it("gives a known key its tier's larger budget and says which tier applied", async () => {
    const results = await statuses(`${gatewayUrl}/api/search/q`, 6, { "X-API-Key": PRO_KEY });
    assert.deepEqual(results, [200, 200, 200, 200, 200, 429]);
    const res = await fetch(`${gatewayUrl}/api/search/q`, { headers: { "X-API-Key": PRO_KEY } });
    assert.equal(res.headers.get("x-ratelimit-tier"), "pro");
    assert.equal(res.headers.get("ratelimit-limit"), "5");
  });

  it("uses the route's base limit for a known key on a route without a tier override", async () => {
    const res = await fetch(`${gatewayUrl}/api/orders`, { headers: { "X-API-Key": PRO_KEY } });
    assert.equal(res.headers.get("ratelimit-limit"), "3");
  });
});

describe("required API keys", () => {
  it("rejects a missing key with 401 and a WWW-Authenticate hint", async () => {
    const res = await fetch(`${gatewayUrl}/partner/v1/orders`);
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate") ?? "", /X-API-Key/);
  });

  it("rejects an unknown key with 401", async () => {
    const res = await fetch(`${gatewayUrl}/partner/v1/orders`, { headers: { "X-API-Key": "guess" } });
    assert.equal(res.status, 401);
    assert.equal(((await res.json()) as { message: string }).message, "Unknown API key");
  });

  it("lets a listed key through, forwarding the full path when stripPrefix is false", async () => {
    const res = await fetch(`${gatewayUrl}/partner/v1/orders?x=1`, { headers: { "X-API-Key": PRO_KEY } });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { path: "/partner/v1/orders?x=1" });
  });
});

describe("per-route fail mode during a Redis outage", () => {
  it("rejects with 503 on a fail-closed route instead of running unmetered", async () => {
    const started = Date.now();
    const res = await fetch(`${deadGatewayUrl}/auth/login`);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("retry-after"), "1");
    assert.equal(res.headers.get("x-ratelimit-enforced"), "false");
    assert.ok(Date.now() - started < 1000, "failing closed must be as fast as failing open");
  });

  it("still serves a fail-open route on the same gateway", async () => {
    const res = await fetch(`${deadGatewayUrl}/public/hello`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-ratelimit-enforced"), "false");
  });

  it("counts fail-closed rejections per route", async () => {
    await fetch(`${deadGatewayUrl}/auth/login`);
    const metrics = await (await fetch(`${deadGatewayUrl}/metrics`)).text();
    assert.match(metrics, /gateway_requests_total\{[^}]*outcome="failed_closed"[^}]*route="login"[^}]*\}\s+[1-9]/);
  });
});
