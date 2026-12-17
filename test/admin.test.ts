// End-to-end tests for the operator console at /_admin: the real gateway
// (routing, limiting against a real Redis, proxying) with the admin API
// mounted, driven over real sockets. What's under test is what an operator
// relies on: the console is off unless a token is set, nobody without the
// token gets anything, budgets read without being spent, a reset really
// unblocks a client, and nothing secret is ever returned.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { Redis } from "ioredis";
import { ConfigError, parseConfig } from "../src/config.js";
import { createGateway, type Gateway } from "../src/gateway.js";
import { hashApiKey } from "../src/policy.js";
import { closeRedis } from "../src/redis.js";
import { adminTokenProblem } from "../src/env.js";

const run = `${process.pid}-${Date.now()}`.slice(-10);
const TOKEN = `admin-token-${run}-0123456789abcdef0123456789`;
const PRO_KEY = `pro-key-${run}`;
const auth = { Authorization: `Bearer ${TOKEN}` };

const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { maxRetriesPerRequest: 1 });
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

const ORDERS = `orders-${run}`;
const TENANT = `tenant-${run}`;
const SHADOW = `shadow-${run}`;
let upstreamUrl: string;
let gatewayUrl: string;
let noAdminUrl: string;
let deadUrl: string;
let gateway: Gateway;

function rawConfig() {
  return {
    defaults: { upstream: upstreamUrl, windowSeconds: 600 },
    routes: [
      { id: ORDERS, path: "/orders", algorithm: "token-bucket", limit: 2, tiers: { pro: { limit: 3 } } },
      { id: TENANT, path: "/tenant", algorithm: "sliding-window", limit: 2, limitBy: { header: "X-Tenant" } },
      { id: SHADOW, path: "/shadow", algorithm: "fixed-window", limit: 1, mode: "shadow" },
    ],
    apiKeys: [{ name: "pro customer", sha256: hashApiKey(PRO_KEY), tier: "pro" }],
  };
}
const defaults = () => ({ upstream: upstreamUrl, limit: 5, windowSeconds: 600 });

function makeGateway(redisClient: Redis, adminToken?: string): Gateway {
  return createGateway({
    config: parseConfig(rawConfig(), defaults()),
    instanceId: "admin-test",
    trustProxy: false,
    upstreamTimeoutMs: 2000,
    redis: redisClient,
    isRedisReady: () => true,
    redisStatus: () => "ready",
    isShuttingDown: () => false,
    ...(adminToken ? { adminToken } : {}),
  });
}

before(async () => {
  const upstream = express();
  upstream.use((req, res) => res.json({ path: req.url }));
  upstreamUrl = await listen(upstream);
  gateway = makeGateway(redis, TOKEN);
  gatewayUrl = await listen(gateway);
  noAdminUrl = await listen(makeGateway(redis));
  deadUrl = await listen(makeGateway(deadRedis, TOKEN));
});

after(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  await redis.quit();
  deadRedis.disconnect();
  await closeRedis();
});

const getJson = async (path: string, headers: Record<string, string> = auth) => {
  const res = await fetch(`${gatewayUrl}${path}`, { headers });
  return { res, body: (await res.json()) as Record<string, any> };
};
const postJson = async (path: string, body: unknown, headers: Record<string, string> = auth) => {
  const res = await fetch(`${gatewayUrl}${path}`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { res, body: (await res.json()) as Record<string, any> };
};

describe("admin console: off by default and locked", () => {
  it("does not exist when no ADMIN_TOKEN is configured", async () => {
    for (const path of ["/_admin", "/_admin/api/overview"]) {
      const res = await fetch(`${noAdminUrl}${path}`, { headers: auth });
      assert.equal(res.status, 404, path);
    }
  });

  it("refuses API calls without the token, or with a wrong one, before touching Redis", async () => {
    const attempts: Array<Record<string, string>> = [{}, { Authorization: "Bearer nope" }, { Authorization: `Basic ${TOKEN}` }];
    for (const headers of attempts) {
      const { res } = await getJson("/_admin/api/overview", headers);
      assert.equal(res.status, 401);
      assert.match(res.headers.get("www-authenticate") ?? "", /Bearer/);
    }
    // Auth runs before the body is parsed: no 400 that confirms the endpoint shape.
    const { res } = await postJson(`/_admin/api/routes/${ORDERS}/reset`, "{not json", {});
    assert.equal(res.status, 401);
    const metrics = await (await fetch(`${gatewayUrl}/metrics`)).text();
    assert.match(metrics, /gateway_admin_requests_total\{action="overview",result="unauthorized"\} [1-9]/);
  });

  it("serves the console page with a strict CSP and no inline script", async () => {
    const res = await fetch(`${gatewayUrl}/_admin`);
    assert.equal(res.status, 200);
    const csp = res.headers.get("content-security-policy") ?? "";
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const html = await res.text();
    assert.match(html, /<script src="\/_admin\/app.js"><\/script>/);
    assert.doesNotMatch(html, /<script>/);
    const js = await fetch(`${gatewayUrl}/_admin/app.js`);
    assert.match(js.headers.get("content-type") ?? "", /javascript/);
    assert.doesNotMatch(await js.text(), /innerHTML/, "client-chosen values must be written as text");
  });

  it("reserves /_admin so no route can shadow it", () => {
    assert.throws(
      () => parseConfig({ routes: [{ path: "/_admin/x" }] }, defaults()),
      (err: Error) => err instanceof ConfigError && /reserved/.test(err.message)
    );
  });

  it("rejects short admin tokens", () => {
    assert.match(adminTokenProblem("short") ?? "", /at least 32 bytes/);
    assert.equal(adminTokenProblem(TOKEN), undefined);
  });
});

describe("admin console: reading and resetting budgets", () => {
  it("shows the effective routes and API keys without any secret", async () => {
    const { res, body } = await getJson("/_admin/api/overview");
    assert.equal(res.status, 200);
    assert.deepEqual(
      body.routes.map((r: { id: string }) => r.id),
      [ORDERS, TENANT, SHADOW]
    );
    assert.deepEqual(body.apiKeys, [{ name: "pro customer", tier: "pro", sha256Prefix: hashApiKey(PRO_KEY).slice(0, 8), source: "config" }]);
    const text = JSON.stringify(body);
    assert.ok(!text.includes(hashApiKey(PRO_KEY)), "the full key hash is not returned");
    assert.ok(!text.includes(PRO_KEY));
    assert.equal(body.config.version, gateway.currentConfig().version);
  });

  it("lists throttled clients first, naming API keys from the config", async () => {
    for (let i = 0; i < 4; i++) await fetch(`${gatewayUrl}/orders/x`, { headers: { "X-API-Key": PRO_KEY } });
    await fetch(`${gatewayUrl}/orders/x`);
    const { body } = await getJson(`/_admin/api/routes/${ORDERS}/clients`);
    assert.equal(body.total, 2);
    assert.equal(body.limited, 1);
    const [first, second] = body.clients;
    assert.equal(first.label, 'API key "pro customer"');
    assert.equal(first.tier, "pro");
    assert.equal(first.limit, 3, "the pro tier's own limit");
    assert.equal(first.remaining, 0);
    assert.equal(first.limited, true);
    assert.equal(second.label, "IP 127.0.0.1");
    assert.equal(second.tier, "default");
    assert.equal(second.remaining, 1);
  });

  it("looks one customer up by API key name without spending their budget", async () => {
    for (let i = 0; i < 3; i++) {
      const { body } = await getJson(`/_admin/api/routes/${ORDERS}/budget?apiKey=${encodeURIComponent("pro customer")}`);
      assert.equal(body.remaining, 0);
      assert.equal(body.limited, true);
      assert.ok(body.retryAfterMs > 0);
    }
  });

  it("reset unblocks the customer on every replica's next request", async () => {
    assert.equal((await fetch(`${gatewayUrl}/orders/x`, { headers: { "X-API-Key": PRO_KEY } })).status, 429);
    const { res, body } = await postJson(`/_admin/api/routes/${ORDERS}/reset`, { apiKey: "pro customer" });
    assert.equal(res.status, 200);
    assert.equal(body.reset, true);
    assert.equal(body.remaining, 3);
    // A second gateway on the same Redis (another replica) sees the reset too.
    const other = await listen(makeGateway(redis));
    const next = await fetch(`${other}/orders/x`, { headers: { "X-API-Key": PRO_KEY } });
    assert.equal(next.status, 200);
    assert.equal(next.headers.get("ratelimit-remaining"), "2");
  });

  it("looks up and resets a header-keyed client by tier and identity", async () => {
    for (let i = 0; i < 3; i++) await fetch(`${gatewayUrl}/tenant/a`, { headers: { "X-Tenant": "acme" } });
    const lookup = await getJson(`/_admin/api/routes/${TENANT}/budget?tier=default&client=hdr:acme`);
    assert.equal(lookup.body.remaining, 0);
    assert.equal(lookup.body.label, "header acme");
    const reset = await postJson(`/_admin/api/routes/${TENANT}/reset`, { tier: "default", client: "hdr:acme" });
    assert.equal(reset.body.remaining, 2);
    assert.equal((await fetch(`${gatewayUrl}/tenant/a`, { headers: { "X-Tenant": "acme" } })).status, 200);
  });

  it("marks a shadow route so the console says 'would be limited'", async () => {
    await fetch(`${gatewayUrl}/shadow/a`);
    await fetch(`${gatewayUrl}/shadow/a`);
    const { body } = await getJson(`/_admin/api/routes/${SHADOW}/clients`);
    assert.equal(body.mode, "shadow");
    assert.equal(body.limited, 1);
  });

  it("validates input with clear messages", async () => {
    const cases: Array<[string, number, RegExp]> = [
      [`/_admin/api/routes/nope/clients`, 404, /No route/],
      [`/_admin/api/routes/${ORDERS}/budget?client=1.2.3.4`, 400, /must start with/],
      [`/_admin/api/routes/${ORDERS}/budget?client=key:${PRO_KEY}`, 400, /by name/],
      [`/_admin/api/routes/${ORDERS}/budget?tier=gold&client=ip:1.2.3.4`, 400, /tier/],
      [`/_admin/api/routes/${ORDERS}/budget?apiKey=ghost`, 404, /No API key/],
      [`/_admin/api/routes/${ORDERS}/clients?max=0`, 400, /max/],
    ];
    for (const [path, status, message] of cases) {
      const { res, body } = await getJson(path);
      assert.equal(res.status, status, path);
      assert.match(body.message, message, path);
    }
    const bad = await postJson(`/_admin/api/routes/${ORDERS}/reset`, "{not json");
    assert.equal(bad.res.status, 400);
  });

  it("shows a config reload immediately", async () => {
    const next = rawConfig();
    next.routes.push({ id: `new-${run}`, path: "/new", algorithm: "token-bucket", limit: 9 } as (typeof next.routes)[number]);
    gateway.applyConfig(parseConfig(next, defaults()));
    const { body } = await getJson("/_admin/api/overview");
    assert.ok(body.routes.some((r: { id: string }) => r.id === `new-${run}`));
    assert.equal(body.config.version, gateway.currentConfig().version);
  });

  it("answers 503, not 500, when Redis is unreachable", async () => {
    const res = await fetch(`${deadUrl}/_admin/api/routes/${ORDERS}/clients`, { headers: auth });
    assert.equal(res.status, 503);
    assert.match(((await res.json()) as { message: string }).message, /Redis/);
  });
});
