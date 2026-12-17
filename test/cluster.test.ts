// Runs the limiters, the admin console and the gateway against a real Redis
// Cluster. Needs REDIS_CLUSTER_NODES (CI starts a 3-master cluster with
// scripts/start-redis-cluster.sh); run with `npm run test:cluster`.
//
// What is under test is everything that differs between one Redis and a
// cluster: limits must hold for clients whose keys live on different masters,
// the admin console's batched reads must work across slots (a plain pipeline
// or MGET is refused there), listing must find clients on every master (SCAN
// only walks one node), and a standalone connection to a cluster node must be
// recognised instead of quietly failing open.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { Cluster, Redis } from "ioredis";
import { parseConfig } from "../src/config.js";
import { createGateway } from "../src/gateway.js";
import { hashApiKey } from "../src/policy.js";
import { closeRedis } from "../src/redis.js";
import { connectedToClusterNode, isClusterClient, parseClusterNodes, readBatch } from "../src/redisCluster.js";
import { TokenBucketLimiter } from "../src/limiters/tokenBucket.js";
import { SlidingWindowLimiter } from "../src/limiters/slidingWindow.js";
import { FixedWindowLimiter } from "../src/limiters/fixedWindow.js";
import type { InspectableLimiter } from "../src/limiters/types.js";
import { OverrideStore } from "../src/overrides.js";
import { KeyStore } from "../src/keyStore.js";

const raw = process.env.REDIS_CLUSTER_NODES;
if (!raw) {
  throw new Error("REDIS_CLUSTER_NODES is not set. Start a cluster with scripts/start-redis-cluster.sh first.");
}
const { setting, problem } = parseClusterNodes(raw);
if (!setting) throw new Error(problem);

const cluster = new Cluster(setting.nodes, {
  enableAutoPipelining: true,
  redisOptions: { maxRetriesPerRequest: 1 },
});
const run = `ct${process.pid}${Date.now()}`.slice(-12);
const CLIENTS = Array.from({ length: 24 }, (_, i) => `client-${i}`);
const TOKEN = `cluster-admin-token-${run}-0123456789abcdef`;
const auth = { Authorization: `Bearer ${TOKEN}` };

const servers: http.Server[] = [];
async function listen(app: express.Express): Promise<string> {
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

before(async () => {
  await new Promise<void>((resolve, reject) => {
    if (cluster.status === "ready") return resolve();
    cluster.once("ready", resolve);
    cluster.once("error", reject);
  });
});

after(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  cluster.disconnect();
  await closeRedis();
});

/** Which master holds each key, by asking every master which of the keys it has. */
async function mastersHolding(keys: string[]): Promise<number> {
  let holding = 0;
  for (const node of cluster.nodes("master")) {
    const counts = await Promise.all(keys.map((k) => node.exists(k).catch(() => 0)));
    if (counts.some((c) => c > 0)) holding++;
  }
  return holding;
}

const limiters: [string, (limit: number) => InspectableLimiter, (logical: string) => string][] = [
  ["token bucket", (limit) => new TokenBucketLimiter({ capacity: limit, refillRatePerSecond: limit / 600 }, cluster), (k) => `tb:${k}`],
  ["sliding window", (limit) => new SlidingWindowLimiter({ limit, windowMs: 600_000 }, cluster), (k) => `sw:${k}`],
  ["fixed window", (limit) => new FixedWindowLimiter({ limit, windowSeconds: 600 }, cluster), (k) => `fw:${k}:${Math.floor(Date.now() / 600_000)}`],
];

describe("the test cluster", () => {
  it("has more than one master, so keys really are spread out", () => {
    assert.equal(isClusterClient(cluster), true);
    assert.ok(cluster.nodes("master").length >= 2, "need at least 2 masters");
  });
});

for (const [name, make, redisKey] of limiters) {
  describe(`${name} on Redis Cluster`, () => {
    const limiter = make(3);
    const prefix = `${run}-${name.replace(" ", "")}:default:`;
    const logical = CLIENTS.map((c) => `${prefix}${c}`);

    it("enforces the exact limit for every client, whichever master holds its key", async () => {
      for (const key of logical) {
        const outcomes: boolean[] = [];
        for (let i = 0; i < 5; i++) outcomes.push((await limiter.check(key)).allowed);
        assert.deepEqual(outcomes, [true, true, true, false, false], key);
      }
      assert.ok((await mastersHolding(logical.map(redisKey))) >= 2, "clients landed on at least two masters");
    });

    it("reads every client's budget in one call across slots, without spending it", async () => {
      for (let round = 0; round < 2; round++) {
        const snapshots = await limiter.peekMany(logical);
        assert.equal(snapshots.length, CLIENTS.length);
        for (const s of snapshots) {
          assert.equal(s.tracked, true);
          assert.equal(s.remaining, 0);
          assert.ok(s.retryAfterMs > 0);
        }
      }
      const [untracked] = await limiter.peekMany([`${prefix}never-seen`]);
      assert.equal(untracked!.tracked, false);
      assert.equal(untracked!.remaining, 3);
    });

    it("lists clients from every master, with a cap", async () => {
      const all = await limiter.scan(prefix, 1000);
      const found = all.keys.map((k) => limiter.logicalKey(k)).filter(Boolean).sort();
      assert.deepEqual(found, [...logical].sort());
      assert.equal(all.truncated, false);
      const capped = await limiter.scan(prefix, 5);
      assert.equal(capped.keys.length, 5);
      assert.equal(capped.truncated, true);
    });

    it("reset gives one client its budget back and leaves the others alone", async () => {
      assert.equal(await limiter.reset(logical[7]!), 1);
      assert.equal((await limiter.check(logical[7]!)).allowed, true);
      assert.equal((await limiter.check(logical[8]!)).allowed, false);
    });
  });
}

describe("batched reads on Redis Cluster", () => {
  it("works where a plain pipeline and MGET are refused", async () => {
    const keys = CLIENTS.map((c) => `${run}:batch:${c}`);
    for (const [i, k] of keys.entries()) await cluster.set(k, String(i));
    // The failure this code exists to avoid, measured here so a change in
    // the client library's behaviour would be noticed.
    await assert.rejects(cluster.mget(...keys), /CROSSSLOT|same slot/);
    const pipeline = cluster.pipeline();
    for (const k of keys) pipeline.get(k);
    await assert.rejects(pipeline.exec(), /same slot/);

    const replies = await readBatch(cluster, keys.map((k) => ["get", k]));
    assert.deepEqual(replies, keys.map((_k, i) => String(i)));
    await Promise.all(keys.map((k) => cluster.del(k)));
  });
});

describe("misconfiguration guard", () => {
  it("recognises a standalone connection to a cluster node", async () => {
    const seed = setting.nodes[0]!;
    const direct = new Redis({ host: seed.host, port: seed.port, maxRetriesPerRequest: 1 });
    try {
      assert.equal(await connectedToClusterNode(direct), true);
    } finally {
      direct.disconnect();
    }
  });
});

describe("the gateway and admin console on Redis Cluster", () => {
  let upstreamUrl: string;
  const ROUTE = `orders-${run}`;
  const KEY = `pro-${run}`;
  const gatewayOn = () =>
    createGateway({
      config: parseConfig(
        {
          defaults: { upstream: upstreamUrl, windowSeconds: 600 },
          routes: [{ id: ROUTE, path: "/orders", algorithm: "sliding-window", limit: 2, tiers: { pro: { limit: 4 } } }],
          apiKeys: [{ name: "pro customer", sha256: hashApiKey(KEY), tier: "pro" }],
        },
        { upstream: "http://unused", limit: 2, windowSeconds: 600 }
      ),
      instanceId: "cluster-test",
      trustProxy: false,
      upstreamTimeoutMs: 2000,
      redis: cluster,
      isRedisReady: () => true,
      redisStatus: () => "ready (cluster)",
      isShuttingDown: () => false,
      adminToken: TOKEN,
    });

  before(async () => {
    const upstream = express();
    upstream.use((req, res) => res.json({ path: req.url }));
    upstreamUrl = await listen(upstream);
  });

  it("two replicas share one limit per client, and the console lists and resets them", async () => {
    const [a, b] = [await listen(gatewayOn()), await listen(gatewayOn())];
    const tenants = Array.from({ length: 10 }, (_, i) => `tenant-${i}`);
    for (const t of tenants) {
      const codes: number[] = [];
      for (let i = 0; i < 4; i++) {
        const res = await fetch(`${i % 2 ? a : b}/orders/x`, { headers: { "X-API-Key": `${t}-${run}` } });
        codes.push(res.status);
      }
      assert.deepEqual(codes, [200, 200, 429, 429], t);
    }
    for (let i = 0; i < 5; i++) await fetch(`${a}/orders/x`, { headers: { "X-API-Key": KEY } });

    const list = await fetch(`${a}/_admin/api/routes/${ROUTE}/clients`, { headers: auth });
    assert.equal(list.status, 200);
    const body = (await list.json()) as { total: number; limited: number; clients: { label: string; limited: boolean }[] };
    assert.equal(body.total, 11, "10 tenants plus the pro customer, wherever their keys live");
    assert.equal(body.limited, 11);
    assert.ok(body.clients.some((c) => c.label === 'API key "pro customer"'));

    const reset = await fetch(`${b}/_admin/api/routes/${ROUTE}/reset`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: "pro customer" }),
    });
    assert.equal(reset.status, 200);
    assert.equal(((await reset.json()) as { remaining: number }).remaining, 4);
    assert.equal((await fetch(`${a}/orders/x`, { headers: { "X-API-Key": KEY } })).status, 200);
  });
});

describe("temporary overrides on Redis Cluster", () => {
  it("reach a replica on another cluster connection by pub/sub, and apply there", async () => {
    const upstream = express();
    upstream.use((_req, res) => res.json({ ok: true }));
    const upstreamUrl = await listen(upstream);
    const second = new Cluster(setting.nodes, { enableAutoPipelining: true, redisOptions: { maxRetriesPerRequest: 1 } });
    await new Promise<void>((resolve) => (second.status === "ready" ? resolve() : second.once("ready", () => resolve())));
    const hash = `gw:overrides:cluster:${run}`;
    const storeA = new OverrideStore(cluster, { key: hash, reconcileMs: 3_600_000 });
    const storeB = new OverrideStore(second, { key: hash, reconcileMs: 3_600_000 });
    await Promise.all([storeA.start(), storeB.start()]);
    const route = `ovr-${run}`;
    const make = (client: Cluster, overrides: OverrideStore) =>
      createGateway({
        config: parseConfig(
          { routes: [{ id: route, path: "/o", algorithm: "token-bucket", limit: 2, upstream: upstreamUrl }] },
          { upstream: upstreamUrl, limit: 2, windowSeconds: 600 }
        ),
        instanceId: "cluster-override",
        trustProxy: false,
        upstreamTimeoutMs: 2000,
        redis: client,
        isRedisReady: () => true,
        redisStatus: () => "ready (cluster)",
        isShuttingDown: () => false,
        adminToken: TOKEN,
        overrides,
      });
    try {
      const [a, b] = [await listen(make(cluster, storeA)), await listen(make(second, storeB))];
      const put = await fetch(`${a}/_admin/api/routes/${route}/overrides`, {
        method: "PUT",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ client: "ip:127.0.0.1", limit: 5, durationSeconds: 120, resetBudget: true }),
      });
      assert.equal(put.status, 200, await put.clone().text());
      const start = Date.now();
      while (storeB.get(`${route}:default:ip:127.0.0.1`) === undefined) {
        assert.ok(Date.now() - start < 2000, "replica B never saw the override");
        await new Promise((r) => setTimeout(r, 5));
      }
      const codes: number[] = [];
      for (let i = 0; i < 6; i++) codes.push((await fetch(`${i % 2 ? a : b}/o/x`)).status);
      assert.deepEqual(codes, [200, 200, 200, 200, 200, 429], "limit 5 across both replicas, keys on any master");
    } finally {
      await Promise.all([storeA.stop(), storeB.stop()]);
      await cluster.del(hash);
      second.disconnect();
    }
  });
});

describe("API keys issued from the console on Redis Cluster", () => {
  it("issue on one replica, use and revoke on another cluster connection", async () => {
    const upstream = express();
    upstream.use((_req, res) => res.json({ ok: true }));
    const upstreamUrl = await listen(upstream);
    const second = new Cluster(setting.nodes, { enableAutoPipelining: true, redisOptions: { maxRetriesPerRequest: 1 } });
    await new Promise<void>((resolve) => (second.status === "ready" ? resolve() : second.once("ready", () => resolve())));
    const hash = `gw:apikeys:cluster:${run}`;
    const keysA = new KeyStore(cluster, { key: hash, reconcileMs: 3_600_000 });
    const keysB = new KeyStore(second, { key: hash, reconcileMs: 3_600_000 });
    await Promise.all([keysA.start(), keysB.start()]);
    const route = `keys-${run}`;
    const make = (client: Cluster, keys: KeyStore) =>
      createGateway({
        config: parseConfig(
          {
            apiKeyTiers: ["pro"],
            routes: [{ id: route, path: "/k", algorithm: "token-bucket", limit: 2, requireApiKey: true, tiers: { pro: { limit: 4 } }, upstream: upstreamUrl }],
          },
          { upstream: upstreamUrl, limit: 2, windowSeconds: 600 }
        ),
        instanceId: "cluster-keys",
        trustProxy: false,
        upstreamTimeoutMs: 2000,
        redis: client,
        isRedisReady: () => true,
        redisStatus: () => "ready (cluster)",
        isShuttingDown: () => false,
        adminToken: TOKEN,
        keys,
      });
    try {
      const [a, b] = [await listen(make(cluster, keysA)), await listen(make(second, keysB))];
      const created = await fetch(`${a}/_admin/api/keys`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ name: `cluster-${run}`, tier: "pro" }),
      });
      assert.equal(created.status, 201, await created.clone().text());
      const { key, id } = (await created.json()) as { key: string; id: string };
      const start = Date.now();
      let res = await fetch(`${b}/k/x`, { headers: { "X-API-Key": key } });
      while (res.status === 401) {
        assert.ok(Date.now() - start < 2000, "replica B never saw the key");
        await new Promise((r) => setTimeout(r, 5));
        res = await fetch(`${b}/k/x`, { headers: { "X-API-Key": key } });
      }
      assert.equal(res.headers.get("ratelimit-limit"), "4");
      const revoked = await fetch(`${a}/_admin/api/keys/${id}`, { method: "DELETE", headers: auth });
      assert.equal(revoked.status, 200);
      const stop = Date.now();
      while ((await fetch(`${b}/k/x`, { headers: { "X-API-Key": key } })).status !== 401) {
        assert.ok(Date.now() - stop < 2000, "replica B kept accepting a revoked key");
        await new Promise((r) => setTimeout(r, 5));
      }
    } finally {
      await Promise.all([keysA.stop(), keysB.stop()]);
      await cluster.del(hash);
      const left = await Promise.all(cluster.nodes("master").map((n) => n.keys(`*${route}*`)));
      for (const k of left.flat()) await cluster.del(k);
      second.disconnect();
    }
  });
});
