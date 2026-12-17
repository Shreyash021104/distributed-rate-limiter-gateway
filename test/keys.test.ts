// API keys issued from the admin console, end to end: the admin API issues
// one (the plaintext is returned once and stored nowhere), every replica
// accepts it within milliseconds through pub/sub, a tier change applies at
// once, a revoke locks it out everywhere, and expired keys stop working.
// Runs against a real Redis, over real sockets, with two gateway replicas.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { Redis } from "ioredis";
import { ConfigError, parseConfig } from "../src/config.js";
import { createGateway } from "../src/gateway.js";
import { hashApiKey } from "../src/policy.js";
import { closeRedis } from "../src/redis.js";
import {
  cleanKeyName,
  generateApiKey,
  isWellFormedApiKey,
  KeyStore,
  keyId,
  parseManagedKey,
  sha256Hex,
} from "../src/keyStore.js";

const run = `${process.pid}-${Date.now()}`.slice(-10);
const TOKEN = `admin-token-${run}-0123456789abcdef0123456789`;
const FILE_KEY = `file-key-${run}`;
const auth = { Authorization: `Bearer ${TOKEN}` };
const HASH = `gw:apikeys:test:${run}`;

const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { maxRetriesPerRequest: 1 });
const redisB = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { maxRetriesPerRequest: 1 });
// Reconcile set to an hour, so only pub/sub can explain replica B seeing a change.
const storeA = new KeyStore(redis, { key: HASH, reconcileMs: 3_600_000 });
const storeB = new KeyStore(redisB, { key: HASH, reconcileMs: 3_600_000 });

const PAID = `paid-${run}`;
const OPEN = `open-${run}`;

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

function config() {
  return parseConfig(
    {
      defaults: { upstream: upstreamUrl, windowSeconds: 600, algorithm: "token-bucket" },
      apiKeyTiers: ["free", "pro"],
      routes: [
        { id: PAID, path: "/paid", limit: 2, requireApiKey: true, tiers: { free: { limit: 3 }, pro: { limit: 50 } } },
        { id: OPEN, path: "/open", limit: 5 },
      ],
      apiKeys: [{ name: "from-file", sha256: hashApiKey(FILE_KEY), tier: "partner" }],
    },
    { upstream: upstreamUrl, limit: 5, windowSeconds: 600 }
  );
}

function makeGateway(client: Redis, keys: KeyStore, instanceId: string) {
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
    keys,
  });
}

before(async () => {
  const upstream = express();
  upstream.use((req, res) => res.json({ path: req.url }));
  upstreamUrl = await listen(upstream);
  await Promise.all([storeA.start(), storeB.start()]);
  urlA = await listen(makeGateway(redis, storeA, "replica-a"));
  urlB = await listen(makeGateway(redisB, storeB, "replica-b"));
});

after(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  await Promise.all([storeA.stop(), storeB.stop()]);
  const leftovers = await redis.keys(`${PAID}:*`);
  if (leftovers.length) await redis.del(...leftovers);
  await redis.del(HASH);
  await redis.quit();
  await redisB.quit();
  await closeRedis();
});

const admin = async (method: string, path: string, body?: unknown, headers: Record<string, string> = auth) => {
  const res = await fetch(`${urlA}/_admin/api${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { res, body: (await res.json()) as Record<string, any> };
};

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 2000): Promise<number> {
  const start = performance.now();
  while (!(await check())) {
    if (performance.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 2));
  }
  return performance.now() - start;
}

describe("key format", () => {
  it("issues gwk_ keys with a checksum that catches typos offline", () => {
    const key = generateApiKey();
    assert.match(key, /^gwk_[0-9A-Za-z]{36}$/);
    assert.ok(isWellFormedApiKey(key));
    const last = key.at(-1)!;
    assert.equal(isWellFormedApiKey(key.slice(0, -1) + (last === "a" ? "b" : "a")), false);
    const middle = key[10] === "x" ? "y" : "x";
    assert.equal(isWellFormedApiKey(key.slice(0, 10) + middle + key.slice(11)), false);
    assert.notEqual(generateApiKey(), key);
  });

  it("rejects bad names and stored entries", () => {
    assert.equal(cleanKeyName("  acme-prod "), "acme-prod");
    assert.throws(() => cleanKeyName(""), TypeError);
    assert.throws(() => cleanKeyName("<script>"), TypeError);
    assert.throws(() => cleanKeyName("x".repeat(65)), TypeError);
    const now = Date.now();
    const sha = "a".repeat(64);
    assert.equal(parseManagedKey("_v", "3", now), undefined);
    assert.equal(parseManagedKey(sha, "not json", now), undefined);
    assert.equal(parseManagedKey(sha, JSON.stringify({ name: "x", tier: "pro", expiresAt: now - 1 }), now), undefined);
    assert.equal(parseManagedKey(sha, JSON.stringify({ name: "x", tier: "pro" }), now)?.tier, "pro");
  });
});

describe("config: apiKeyTiers", () => {
  const defaults = { upstream: "http://localhost:9000", limit: 5, windowSeconds: 10 };

  it("lets routes define limits for tiers that only console-issued keys use", () => {
    const c = parseConfig({ apiKeyTiers: ["pro"], routes: [{ path: "/a", tiers: { pro: { limit: 9 } } }] }, defaults);
    assert.deepEqual(c.apiKeyTiers, ["pro"]);
    assert.equal(c.routes[0]!.tiers.pro!.limit, 9);
  });

  it("still refuses a route tier nobody can be in, and bad tier names", () => {
    assert.throws(() => parseConfig({ routes: [{ path: "/a", tiers: { pro: { limit: 9 } } }] }, defaults), ConfigError);
    assert.throws(
      () => parseConfig({ apiKeyTiers: ["Pro", "default", 3], routes: [{ path: "/a" }] }, defaults),
      (err: Error) => /"Pro"/.test(err.message) && /"default"/.test(err.message) && /3;/.test(err.message)
    );
    assert.throws(() => parseConfig({ apiKeyTiers: "pro", routes: [{ path: "/a" }] }, defaults), ConfigError);
  });
});

describe("issuing, using and revoking keys from the console", () => {
  let issued: Record<string, any>;

  it("refuses key calls without the admin token", async () => {
    const { res } = await admin("POST", "/keys", { name: "x" }, {});
    assert.equal(res.status, 401);
    assert.equal((await admin("GET", "/keys", undefined, {})).res.status, 401);
  });

  it("issues a key once: the response has the plaintext, Redis and the list do not", async () => {
    const { res, body } = await admin("POST", "/keys", { name: "acme-production", tier: "free", note: "trial" });
    assert.equal(res.status, 201);
    assert.ok(isWellFormedApiKey(body.key));
    assert.equal(body.tier, "free");
    assert.equal(body.expiresAt, null);
    assert.equal(body.id, keyId(sha256Hex(body.key)));
    issued = body;

    const stored = await redis.hgetall(HASH);
    const dump = JSON.stringify(stored);
    assert.ok(!dump.includes(body.key), "the plaintext key must never reach Redis");
    assert.ok(sha256Hex(body.key) in stored);

    const list = await admin("GET", "/keys");
    assert.equal(list.res.status, 200);
    assert.ok(!JSON.stringify(list.body).includes(body.key), "the list must never include the plaintext");
    const names = list.body.keys.map((k: { name: string; source: string }) => `${k.name}/${k.source}`);
    assert.deepEqual(names, ["from-file/config", "acme-production/managed"]);
    assert.deepEqual(list.body.tiers, ["default", "partner", "free", "pro"]);
  });

  it("the other replica accepts the new key within milliseconds, on the key's tier", async () => {
    const ms = await waitFor(() => storeB.get(sha256Hex(issued.key)) !== undefined);
    assert.ok(ms < 1000, `replica B took ${ms} ms`);
    const res = await fetch(`${urlB}/paid/x`, { headers: { "X-API-Key": issued.key } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-ratelimit-tier"), "free");
    assert.equal(res.headers.get("ratelimit-limit"), "3");
    // A key nobody issued is still refused on the key-required route.
    assert.equal((await fetch(`${urlB}/paid/x`, { headers: { "X-API-Key": generateApiKey() } })).status, 401);
  });

  it("the console names the issued key and can look its budget up by name", async () => {
    const { body } = await admin("GET", `/routes/${PAID}/budget?apiKey=acme-production`);
    assert.equal(body.label, 'API key "acme-production"');
    assert.equal(body.tier, "free");
    assert.equal(body.remaining, 2);
    const overview = await admin("GET", "/overview");
    assert.deepEqual(overview.body.keyIssuing.tiers, ["default", "partner", "free", "pro"]);
    assert.ok(overview.body.apiKeys.some((k: { name: string; source: string }) => k.name === "acme-production" && k.source === "managed"));
  });

  it("refuses duplicate names, unknown tiers, JWT-only tiers and bad expiries", async () => {
    assert.equal((await admin("POST", "/keys", { name: "acme-production", tier: "pro" })).res.status, 409);
    assert.equal((await admin("POST", "/keys", { name: "from-file", tier: "pro" })).res.status, 409);
    const badTier = await admin("POST", "/keys", { name: "other", tier: "enterprise" });
    assert.equal(badTier.res.status, 400);
    assert.match(badTier.body.message, /apiKeyTiers/);
    assert.equal((await admin("POST", "/keys", { name: "other", tier: "pro", expiresInDays: 0 })).res.status, 400);
    assert.equal((await admin("POST", "/keys", { name: "other", tier: "pro", expiresInDays: 1.5 })).res.status, 400);
    assert.equal((await admin("POST", "/keys", { tier: "pro" })).res.status, 400);
  });

  it("moving a key to another tier applies on every replica at once", async () => {
    const { res, body } = await admin("PATCH", `/keys/${issued.id}`, { tier: "pro" });
    assert.equal(res.status, 200);
    assert.equal(body.tier, "pro");
    await waitFor(() => storeB.get(sha256Hex(issued.key))?.tier === "pro");
    const after = await fetch(`${urlB}/paid/x`, { headers: { "X-API-Key": issued.key } });
    assert.equal(after.headers.get("x-ratelimit-tier"), "pro");
    assert.equal(after.headers.get("ratelimit-limit"), "50");
    assert.equal((await admin("PATCH", `/keys/${issued.id}`, { expiresAt: 1 })).res.status, 400);
    assert.equal((await admin("PATCH", `/keys/0000000000000000`, { tier: "pro" })).res.status, 404);
  });

  it("revoking locks the key out on every replica within milliseconds", async () => {
    const { res, body } = await admin("DELETE", `/keys/${issued.id}`);
    assert.equal(res.status, 200);
    assert.equal(body.revoked, true);
    const ms = await waitFor(() => storeB.get(sha256Hex(issued.key)) === undefined);
    assert.ok(ms < 1000, `replica B took ${ms} ms`);
    const denied = await fetch(`${urlB}/paid/x`, { headers: { "X-API-Key": issued.key } });
    assert.equal(denied.status, 401);
    assert.equal((await admin("DELETE", `/keys/${issued.id}`)).res.status, 404);
  });

  it("an expired key stops working without anyone deleting it", async () => {
    const plaintext = generateApiKey();
    await storeA.put({
      sha256: sha256Hex(plaintext),
      name: "short-lived",
      tier: "pro",
      createdAt: Date.now(),
      expiresAt: Date.now() + 150,
      createdBy: "test",
      note: "",
    });
    await waitFor(() => storeB.get(sha256Hex(plaintext)) !== undefined);
    assert.equal((await fetch(`${urlB}/paid/x`, { headers: { "X-API-Key": plaintext } })).status, 200);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal((await fetch(`${urlB}/paid/x`, { headers: { "X-API-Key": plaintext } })).status, 401);
    const list = await admin("GET", "/keys");
    assert.ok(!list.body.keys.some((k: { name: string }) => k.name === "short-lived"));
  });

  it("an issued key with an expiry reports it", async () => {
    const { res, body } = await admin("POST", "/keys", { name: "ninety-days", tier: "default", expiresInDays: 90 });
    assert.equal(res.status, 201);
    const days = (Date.parse(body.expiresAt) - Date.now()) / 86_400_000;
    assert.ok(days > 89.9 && days <= 90, `expires in ${days} days`);
    // "default" means the route's own limit, and the key still passes requireApiKey.
    const used = await fetch(`${urlA}/paid/x`, { headers: { "X-API-Key": body.key } });
    assert.equal(used.status, 200);
    assert.equal(used.headers.get("ratelimit-limit"), "2");
  });
});

describe("reconcile without pub/sub", () => {
  it("reads only the version counter when nothing changed, and the whole hash when it did", async () => {
    const watcher = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { maxRetriesPerRequest: 1 });
    await new Promise<void>((resolve) => watcher.once("ready", () => resolve()));
    const store = new KeyStore(watcher, { key: HASH });
    let fullReads = 0;
    const original = watcher.hgetall.bind(watcher);
    (watcher as unknown as { hgetall: typeof original }).hgetall = ((key: string) => {
      fullReads++;
      return original(key);
    }) as typeof original;
    try {
      await store.refresh(false); // first read is always full
      assert.equal(fullReads, 1);
      await store.refresh(false);
      await store.refresh(false);
      assert.equal(fullReads, 1, "no change: version check only");
      const plaintext = generateApiKey();
      await storeA.put({ sha256: sha256Hex(plaintext), name: "late", tier: "pro", createdAt: Date.now(), createdBy: "t", note: "" });
      await store.refresh(false);
      assert.equal(fullReads, 2);
      assert.equal(store.get(sha256Hex(plaintext))?.name, "late");
    } finally {
      await watcher.quit();
    }
  });
});
