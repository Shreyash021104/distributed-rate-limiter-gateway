// Temporary per-client overrides, end to end: the admin API sets them, the
// request path applies them (a raised limit, or a block that never reaches
// Redis), every replica learns about them through pub/sub, and they expire
// on their own. Runs against a real Redis, over real sockets.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { Redis } from "ioredis";
import { parseConfig } from "../src/config.js";
import { createGateway, type Gateway } from "../src/gateway.js";
import { hashApiKey } from "../src/policy.js";
import { closeRedis } from "../src/redis.js";
import { cleanReason, OverrideStore, overrideField, parseOverride, type Override } from "../src/overrides.js";

const run = `${process.pid}-${Date.now()}`.slice(-10);
const TOKEN = `admin-token-${run}-0123456789abcdef0123456789`;
const ACME_KEY = `acme-key-${run}`;
const auth = { Authorization: `Bearer ${TOKEN}` };
const HASH = `gw:overrides:test:${run}`;

const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { maxRetriesPerRequest: 1 });
// Two replicas: each has its own Redis connection and its own store mirror.
const redisB = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { maxRetriesPerRequest: 1 });
// Reconcile set to an hour, so only pub/sub can explain replica B seeing a change.
const storeA = new OverrideStore(redis, { key: HASH, reconcileMs: 3_600_000 });
const storeB = new OverrideStore(redisB, { key: HASH, reconcileMs: 3_600_000 });

const ORDERS = `orders-${run}`;
const SEARCH = `search-${run}`;
const SHADOW = `shadow-${run}`;

const servers: http.Server[] = [];
async function listen(app: express.Express): Promise<string> {
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

let upstreamUrl: string;
let urlA: string;
let urlB: string;
let gatewayA: Gateway;

function config() {
  return parseConfig(
    {
      defaults: { upstream: upstreamUrl, windowSeconds: 600 },
      routes: [
        { id: ORDERS, path: "/orders", algorithm: "token-bucket", limit: 2, tiers: { pro: { limit: 3 } } },
        { id: SEARCH, path: "/search", algorithm: "sliding-window", limit: 2 },
        { id: SHADOW, path: "/shadow", algorithm: "fixed-window", limit: 1, mode: "shadow" },
      ],
      apiKeys: [{ name: "acme", sha256: hashApiKey(ACME_KEY), tier: "pro" }],
    },
    { upstream: upstreamUrl, limit: 5, windowSeconds: 600 }
  );
}

function makeGateway(client: Redis, store: OverrideStore, instanceId: string): Gateway {
  return createGateway({
    config: config(),
    instanceId,
    trustProxy: false,
    upstreamTimeoutMs: 2000,
    redis: client,
    isRedisReady: () => true,
    redisStatus: () => "ready",
    isShuttingDown: () => false,
    adminToken: TOKEN,
    overrides: store,
  });
}

before(async () => {
  const upstream = express();
  upstream.use((req, res) => res.json({ path: req.url }));
  upstreamUrl = await listen(upstream);
  await Promise.all([storeA.start(), storeB.start()]);
  gatewayA = makeGateway(redis, storeA, "replica-a");
  urlA = await listen(gatewayA);
  urlB = await listen(makeGateway(redisB, storeB, "replica-b"));
});

after(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  await Promise.all([storeA.stop(), storeB.stop()]);
  await redis.del(HASH);
  await redis.quit();
  await redisB.quit();
  await closeRedis();
});

const admin = async (method: string, path: string, body?: unknown, headers: Record<string, string> = auth) => {
  const res = await fetch(`${urlA}/_admin/api${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  });
  return { res, body: (await res.json()) as Record<string, any> };
};

async function statuses(url: string, n: number, headers: Record<string, string> = {}): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push((await fetch(url, { headers })).status);
  return out;
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<number> {
  const start = performance.now();
  while (!check()) {
    if (performance.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 2));
  }
  return performance.now() - start;
}

describe("override storage", () => {
  it("parses stored entries, keeping colons inside the client and dropping bad or expired ones", () => {
    const now = Date.now();
    const value = JSON.stringify({ limit: 5, windowSeconds: 60, expiresAt: now + 1000, createdAt: now, reason: "r", setBy: "a" });
    const parsed = parseOverride("orders:pro:ip:2001:db8::1", value, now);
    assert.deepEqual(
      { route: parsed?.route, tier: parsed?.tier, client: parsed?.client, limit: parsed?.limit },
      { route: "orders", tier: "pro", client: "ip:2001:db8::1", limit: 5 }
    );
    assert.equal(parseOverride("orders:pro:ip:1", JSON.stringify({ limit: 5, windowSeconds: 60, expiresAt: now - 1 }), now), undefined);
    assert.equal(parseOverride("orders:pro:ip:1", "{not json", now), undefined);
    assert.equal(parseOverride("orders:pro:ip:1", JSON.stringify({ limit: -1, windowSeconds: 60, expiresAt: now + 1000 }), now), undefined);
    assert.equal(parseOverride("orders::", value, now), undefined);
  });

  it("cleans reasons for log lines and refuses long ones", () => {
    assert.equal(cleanReason("  backfill\nfor\tacme "), "backfill for acme");
    assert.equal(cleanReason(undefined), "");
    assert.throws(() => cleanReason("x".repeat(201)), /at most 200/);
    assert.throws(() => cleanReason(5), /text/);
  });

  it("drops expired entries on write and lets the whole hash expire with its last override", async () => {
    const key = `${HASH}:expiry`;
    const store = new OverrideStore(redis, { key });
    const now = Date.now();
    const base = { tier: "default", limit: 1, windowSeconds: 1, createdAt: now, reason: "", setBy: "t" };
    await store.set({ ...base, route: "a", client: "ip:1", expiresAt: now + 150 });
    await store.set({ ...base, route: "b", client: "ip:2", expiresAt: now + 400 });
    const ttl = await redis.pttl(key);
    assert.ok(ttl > 150 && ttl <= 400, `hash expires with its latest override (pttl ${ttl})`);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(store.get("a:default:ip:1"), undefined, "expired in memory without any Redis call");
    await store.set({ ...base, route: "c", client: "ip:3", expiresAt: Date.now() + 5000 });
    assert.deepEqual(Object.keys(await redis.hgetall(key)).sort(), ["b:default:ip:2", "c:default:ip:3"]);
    await redis.del(key);
  });
});

describe("overrides through the admin API and the request path", () => {
  it("raises one API key's limit on one route, on every replica, within milliseconds", async () => {
    const headers = { "X-API-Key": ACME_KEY };
    assert.deepEqual(await statuses(`${urlA}/orders/x`, 4, headers), [200, 200, 200, 429], "pro tier: 3");

    const field = overrideField({ route: ORDERS, tier: "pro", client: `key:${hashApiKey(ACME_KEY)}` });
    const started = performance.now();
    const { res, body } = await admin("PUT", `/routes/${ORDERS}/overrides`, {
      apiKey: "acme",
      limit: 10,
      windowSeconds: 1,
      durationSeconds: 3600,
      reason: "backfill",
      resetBudget: true,
    });
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.replaced, false);
    assert.equal(body.reset, true, "the throttled customer gets a full budget at once");
    assert.equal(body.override.label, 'API key "acme"');
    assert.equal(body.override.limit, 10);
    // Replica B never had this override set through it.
    const waited = await waitFor(() => storeB.get(field) !== undefined);
    const propagationMs = performance.now() - started;
    assert.ok(propagationMs < 1000, `replica B saw it after ${propagationMs.toFixed(1)} ms`);
    console.log(`# override reached the second replica ${waited.toFixed(1)} ms after the PUT returned`);

    // 10 per second now, on both replicas, sharing one budget.
    const resB = await fetch(`${urlB}/orders/x`, { headers });
    assert.equal(resB.status, 200);
    assert.deepEqual(await statuses(`${urlA}/orders/x`, 9, headers), Array(9).fill(200), "both replicas draw from one budget of 10");
    assert.equal(resB.headers.get("ratelimit-limit"), "10");
    assert.match(resB.headers.get("x-ratelimit-override") ?? "", /^expires-in=(3599|3600)$/);

    const { body: budget } = await admin("GET", `/routes/${ORDERS}/budget?apiKey=acme`);
    assert.equal(budget.limit, 10);
    assert.equal(budget.override.reason, "backfill");
    const { body: list } = await admin("GET", "/overrides");
    const mine = list.overrides.filter((o: { route: string }) => o.route === ORDERS);
    assert.equal(mine.length, 1);
    assert.equal(mine[0].setBy, "replica-a");

    const metrics = await (await fetch(`${urlB}/metrics`)).text();
    assert.match(metrics, new RegExp(`gateway_override_requests_total\\{route="${ORDERS}",kind="custom"\\} [1-9]`));
  });

  it("removing it puts the client back on its normal limit at once", async () => {
    const { res, body } = await admin("DELETE", `/routes/${ORDERS}/overrides?apiKey=acme`);
    assert.equal(res.status, 200);
    assert.equal(body.removed, true);
    const field = overrideField({ route: ORDERS, tier: "pro", client: `key:${hashApiKey(ACME_KEY)}` });
    await waitFor(() => storeB.get(field) === undefined);
    const after = await fetch(`${urlB}/orders/x`, { headers: { "X-API-Key": ACME_KEY } });
    assert.equal(after.headers.get("ratelimit-limit"), "3");
    assert.equal(after.headers.get("x-ratelimit-override"), null);
    const again = await admin("DELETE", `/routes/${ORDERS}/overrides?apiKey=acme`);
    assert.equal(again.body.removed, false);
  });

  it("blocks a client with limit 0 without touching Redis, and says until when", async () => {
    const client = "ip:127.0.0.1";
    const { res } = await admin("PUT", `/routes/${SEARCH}/overrides`, { client, limit: 0, durationSeconds: 900, reason: "scraper" });
    assert.equal(res.status, 200);
    const counterKey = `sw:${SEARCH}:default:${client}`;
    await redis.del(counterKey);
    const blocked = await fetch(`${urlA}/search/q`);
    assert.equal(blocked.status, 429);
    const retry = Number(blocked.headers.get("retry-after"));
    assert.ok(retry > 890 && retry <= 900, `Retry-After ${retry}`);
    assert.equal(blocked.headers.get("ratelimit-limit"), "0");
    assert.match(((await blocked.json()) as { message: string }).message, /temporarily blocked/);
    assert.equal(await redis.exists(counterKey), 0, "a blocked request never reaches the limiter");

    const { body: budget } = await admin("GET", `/routes/${SEARCH}/budget?client=${encodeURIComponent(client)}`);
    assert.equal(budget.limited, true);
    assert.equal(budget.override.blocked, true);
    await admin("DELETE", `/routes/${SEARCH}/overrides?client=${encodeURIComponent(client)}`);
    assert.equal((await fetch(`${urlA}/search/q`)).status, 200);
  });

  it("a block on a shadow route is counted but never rejects", async () => {
    await admin("PUT", `/routes/${SHADOW}/overrides`, { client: "ip:127.0.0.1", limit: 0, durationSeconds: 60 });
    assert.deepEqual(await statuses(`${urlA}/shadow/x`, 2), [200, 200]);
    await admin("DELETE", `/routes/${SHADOW}/overrides?client=ip%3A127.0.0.1`);
  });

  it("keeps applying across a config reload", async () => {
    await admin("PUT", `/routes/${ORDERS}/overrides`, { client: "ip:127.0.0.1", limit: 7, durationSeconds: 60 });
    gatewayA.applyConfig(config());
    const res = await fetch(`${urlA}/orders/x`);
    assert.equal(res.headers.get("ratelimit-limit"), "7");
    const { body } = await admin("PUT", `/routes/${ORDERS}/overrides`, { client: "ip:127.0.0.1", limit: 8, durationSeconds: 60 });
    assert.equal(body.replaced, true, "setting again replaces");
    await admin("DELETE", `/routes/${ORDERS}/overrides?client=ip%3A127.0.0.1`);
  });

  it("goes away on its own when it expires", async () => {
    const now = Date.now();
    const override: Override = {
      route: ORDERS, tier: "default", client: "ip:127.0.0.1", limit: 0, windowSeconds: 600,
      expiresAt: now + 300, createdAt: now, reason: "short", setBy: "test",
    };
    await storeA.set(override); // the API's minimum is 60 s; the store has none
    assert.equal((await fetch(`${urlA}/orders/x`)).status, 429);
    await new Promise((r) => setTimeout(r, 350));
    const res = await fetch(`${urlA}/orders/x`);
    assert.notEqual(res.headers.get("ratelimit-limit"), "0");
    assert.equal(res.headers.get("x-ratelimit-override"), null);
  });

  it("validates input, and checks the token before reading the body", async () => {
    const bad: Array<[unknown, RegExp]> = [
      [{ client: "ip:1.2.3.4", limit: -1, durationSeconds: 60 }, /"limit" must be a whole number/],
      [{ client: "ip:1.2.3.4", limit: 1.5, durationSeconds: 60 }, /"limit"/],
      [{ client: "ip:1.2.3.4", limit: 5, durationSeconds: 10 }, /"durationSeconds" must be a whole number from 60/],
      [{ client: "ip:1.2.3.4", limit: 5, durationSeconds: 60 * 86400 }, /durationSeconds/],
      [{ client: "ip:1.2.3.4", limit: 5, windowSeconds: 0, durationSeconds: 60 }, /windowSeconds/],
      [{ client: "ip:1.2.3.4", limit: 5, durationSeconds: 60, reason: "x".repeat(300) }, /at most 200/],
      [{ client: "1.2.3.4", limit: 5, durationSeconds: 60 }, /must start with/],
      [{ apiKey: "nobody", limit: 5, durationSeconds: 60 }, /No API key/],
    ];
    for (const [body, message] of bad) {
      const { res, body: reply } = await admin("PUT", `/routes/${ORDERS}/overrides`, body);
      assert.ok(res.status === 400 || res.status === 404, `${JSON.stringify(body)} -> ${res.status}`);
      assert.match(reply.message, message);
    }
    const memory = await admin("PUT", `/routes/${SEARCH}/overrides`, { client: "ip:1.2.3.4", limit: 50_000, durationSeconds: 60 });
    assert.equal(memory.res.status, 400);
    assert.match(memory.body.message, /sliding-window route is capped at 10000/);
    const unknown = await admin("PUT", `/routes/nope/overrides`, { client: "ip:1.2.3.4", limit: 5, durationSeconds: 60 });
    assert.equal(unknown.res.status, 404);

    const noToken = await admin("PUT", `/routes/${ORDERS}/overrides`, "{not json", {});
    assert.equal(noToken.res.status, 401);
    const noTokenList = await admin("GET", "/overrides", undefined, {});
    assert.equal(noTokenList.res.status, 401);
    assert.equal((await admin("DELETE", `/routes/${ORDERS}/overrides?client=ip%3A1`, undefined, {})).res.status, 401);
  });
});
