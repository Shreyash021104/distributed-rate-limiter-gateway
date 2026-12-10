// Tests for live config reload and shadow mode, end to end and in-process:
// the real gateway app against a real Redis and a real upstream, with the
// config file on disk being rewritten underneath it. The promises under test:
// a valid edit takes effect for the next request without a restart; an
// invalid edit never takes effect; a request already in flight finishes on
// the policy it started with; and a shadow route measures without rejecting,
// then rejects exactly the same requests once switched to enforce.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { Redis } from "ioredis";
import { loadConfigFile, parseConfig } from "../src/config.js";
import { createConfigReloader, diffConfigs } from "../src/configReload.js";
import { createGateway, type Gateway } from "../src/gateway.js";
import { hashApiKey } from "../src/policy.js";
import { closeRedis } from "../src/redis.js";

const run = `${process.pid}-${Date.now()}`.slice(-10);
const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { maxRetriesPerRequest: 1 });
const dir = mkdtempSync(path.join(tmpdir(), "gw-reload-"));
const configPath = path.join(dir, "gateway.config.json");

const servers: http.Server[] = [];
async function listen(app: express.Express): Promise<string> {
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

let upstreamUrl: string;
let gatewayUrl: string;
let gateway: Gateway;
const defaults = () => ({ upstream: upstreamUrl, limit: 3, windowSeconds: 60 });
const logs: string[] = [];
const errors: string[] = [];

function writeConfig(raw: unknown): void {
  writeFileSync(configPath, typeof raw === "string" ? raw : JSON.stringify(raw, null, 2));
}

function baseConfig(overrides: { limit?: number; mode?: string; extraRoutes?: unknown[] } = {}) {
  return {
    defaults: { upstream: upstreamUrl, windowSeconds: 60 },
    routes: [
      {
        id: `orders-${run}`,
        path: "/orders",
        algorithm: "fixed-window",
        limit: overrides.limit ?? 2,
        ...(overrides.mode ? { mode: overrides.mode } : {}),
      },
      { id: `slow-${run}`, path: "/slow", algorithm: "token-bucket", limit: 100 },
      ...(overrides.extraRoutes ?? []),
    ],
  };
}

let reloader: ReturnType<typeof createConfigReloader>;

before(async () => {
  const upstream = express();
  upstream.use("/wait", (_req, res) => {
    setTimeout(() => res.json({ slow: true }), 400);
  });
  upstream.use((req, res) => res.json({ path: req.url }));
  upstreamUrl = await listen(upstream);

  writeConfig(baseConfig());
  gateway = createGateway({
    config: loadConfigFile(configPath, defaults()),
    instanceId: "reload-test",
    trustProxy: false,
    upstreamTimeoutMs: 2000,
    redis,
    isRedisReady: () => true,
    redisStatus: () => "ready",
    isShuttingDown: () => false,
  });
  gatewayUrl = await listen(gateway);
  reloader = createConfigReloader({
    path: configPath,
    defaults: defaults(),
    current: () => gateway.currentConfig().config,
    apply: (c) => gateway.applyConfig(c),
    log: (l) => logs.push(l),
    logError: (l) => errors.push(l),
  });
});

after(async () => {
  reloader.stop();
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  await redis.quit();
  await closeRedis();
  rmSync(dir, { recursive: true, force: true });
});

async function statuses(url: string, n: number, headers: Record<string, string> = {}): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push((await fetch(url, { headers })).status);
  return out;
}

async function health(): Promise<{ config: { version: string; routes: number } }> {
  return (await (await fetch(`${gatewayUrl}/health`)).json()) as { config: { version: string; routes: number } };
}

describe("live reload", () => {
  it("raises a limit for the very next request, without a restart", async () => {
    writeConfig(baseConfig({ limit: 2 }));
    reloader.reload("manual");
    const client = { "X-API-Key": `raise-${run}` };
    assert.deepEqual(await statuses(`${gatewayUrl}/orders`, 3, client), [200, 200, 429]);

    writeConfig(baseConfig({ limit: 4 }));
    const result = reloader.reload("manual");
    assert.equal(result.result, "applied");
    // Same window, same counter in Redis: fixed-window counts every attempt,
    // so the client is at 3. With the new limit of 4 exactly one more fits.
    // The point: the reload neither reset the budget nor ignored the new
    // limit.
    const after = await fetch(`${gatewayUrl}/orders`, { headers: client });
    assert.equal(after.status, 200);
    assert.equal(after.headers.get("ratelimit-limit"), "4");
  });

  it("adds a new route live: 404 before the reload, proxied after", async () => {
    assert.equal((await fetch(`${gatewayUrl}/reports/q1`)).status, 404);
    writeConfig(baseConfig({ extraRoutes: [{ id: `reports-${run}`, path: "/reports", limit: 10 }] }));
    const result = reloader.reload("manual");
    assert.equal(result.result, "applied");
    assert.ok(result.result === "applied" && result.changes.some((c) => c.startsWith(`+ route reports-${run}`)));
    const res = await fetch(`${gatewayUrl}/reports/q1`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { path: "/q1" });
  });

  it("reports the live version in /health, so replicas can be compared", async () => {
    const before = (await health()).config.version;
    writeConfig(baseConfig({ limit: 7 }));
    const result = reloader.reload("manual");
    const after = await health();
    assert.ok(result.result === "applied");
    assert.notEqual(after.config.version, before);
    assert.equal(after.config.version, result.version);
    assert.equal(after.config.routes, 2);
  });

  it("keeps enforcing the last good policy when the new file is invalid JSON", async () => {
    writeConfig(baseConfig({ limit: 2 }));
    reloader.reload("manual");
    const good = (await health()).config.version;
    writeConfig('{ "routes": [ { "path": "/orders", ');
    const result = reloader.reload("manual");
    assert.equal(result.result, "rejected");
    assert.equal((await health()).config.version, good);
    assert.match(errors.at(-1) ?? "", /reload \(manual\) rejected, still enforcing/);
    const res = await fetch(`${gatewayUrl}/orders`, { headers: { "X-API-Key": `bad-json-${run}` } });
    assert.equal(res.headers.get("ratelimit-limit"), "2");
  });

  it("keeps enforcing the last good policy when the new file fails validation, listing every problem", async () => {
    const good = (await health()).config.version;
    writeConfig({ routes: [{ path: "/orders", limit: 0 }, { path: "/metrics/x" }] });
    const result = reloader.reload("manual");
    assert.equal(result.result, "rejected");
    assert.ok(result.result === "rejected");
    assert.match(result.error, /routes\[0\]\.limit must be a positive integer/);
    assert.match(result.error, /reserved/);
    assert.equal((await health()).config.version, good);
  });

  it("does nothing when the file is re-read with no policy change", async () => {
    writeConfig({ ...baseConfig({ limit: 2 }), _comment: "only a comment changed" });
    const result = reloader.reload("manual");
    assert.equal(result.result, "unchanged");
  });

  it("lets a request already in flight finish on the old policy while new requests use the new one", async () => {
    writeConfig(baseConfig());
    reloader.reload("manual");
    // /slow/wait takes 400ms upstream. Start it, then remove /slow from the
    // config while it is still waiting.
    const inFlight = fetch(`${gatewayUrl}/slow/wait`);
    await new Promise((r) => setTimeout(r, 100));
    writeConfig({ defaults: { upstream: upstreamUrl }, routes: [{ id: `orders-${run}`, path: "/orders", algorithm: "fixed-window", limit: 2, windowSeconds: 60 }] });
    assert.equal(reloader.reload("manual").result, "applied");

    const res = await inFlight;
    assert.equal(res.status, 200, "an in-flight request must not be cut off by a reload");
    assert.deepEqual(await res.json(), { slow: true });
    assert.equal((await fetch(`${gatewayUrl}/slow/wait`)).status, 404, "new requests see the new route table");
  });

  it("picks up an edit on its own when watching the file", async () => {
    writeConfig(baseConfig({ limit: 2 }));
    reloader.reload("manual");
    const before = (await health()).config.version;
    reloader.watch(250);
    // mtime resolution on some filesystems is 1s; wait past it so the
    // rewrite is visible as a change.
    await new Promise((r) => setTimeout(r, 1100));
    writeConfig(baseConfig({ limit: 9 }));
    const deadline = Date.now() + 5000;
    let version = before;
    while (Date.now() < deadline && version === before) {
      await new Promise((r) => setTimeout(r, 100));
      version = (await health()).config.version;
    }
    reloader.stop();
    assert.notEqual(version, before, "the watcher should have applied the edit");
    const res = await fetch(`${gatewayUrl}/orders`, { headers: { "X-API-Key": `watch-${run}` } });
    assert.equal(res.headers.get("ratelimit-limit"), "9");
    assert.ok(logs.some((l) => l.includes("reload (watch) applied")));
  });

  it("counts reloads by result in /metrics", async () => {
    const metrics = await (await fetch(`${gatewayUrl}/metrics`)).text();
    assert.match(metrics, /gateway_config_reloads_total\{result="applied",trigger="manual"\}\s+[1-9]/);
    assert.match(metrics, /gateway_config_reloads_total\{result="rejected",trigger="manual"\}\s+[1-9]/);
    assert.match(metrics, /gateway_config_info\{version="[0-9a-f]{12}"\}\s+1/);
  });
});

describe("shadow mode, end to end", () => {
  it("measures without rejecting, then rejects the same traffic once switched to enforce", async () => {
    writeConfig(baseConfig({ limit: 2, mode: "shadow" }));
    assert.equal(reloader.reload("manual").result, "applied");
    const client = { "X-API-Key": `shadow-${run}` };

    // 4 requests against a limit of 2: all served, none told about a limit.
    const shadowed = await Promise.all([1, 2, 3, 4].map(() => fetch(`${gatewayUrl}/orders`, { headers: client })));
    assert.deepEqual(
      shadowed.map((r) => r.status),
      [200, 200, 200, 200]
    );
    assert.ok(shadowed.every((r) => r.headers.get("ratelimit-limit") === null));
    const metrics = await (await fetch(`${gatewayUrl}/metrics`)).text();
    assert.match(metrics, new RegExp(`outcome="shadow_rejected",route="orders-${run}",tier="default"\\}\\s+2`));

    // Flip to enforce with a reload: the same client, same window, same
    // counter, so it is already over and gets 429 straight away.
    writeConfig(baseConfig({ limit: 2, mode: "enforce" }));
    const result = reloader.reload("manual");
    assert.ok(result.result === "applied" && result.changes.some((c) => c.includes("shadow") && c.includes("enforce")));
    assert.equal((await fetch(`${gatewayUrl}/orders`, { headers: client })).status, 429);
  });
});

describe("diffConfigs", () => {
  it("lists added, removed and changed routes and counts key changes without printing hashes", () => {
    const d = { upstream: "http://u", limit: 5, windowSeconds: 10 };
    const before = parseConfig(
      {
        routes: [{ id: "a", path: "/a" }, { id: "b", path: "/b" }],
        apiKeys: [
          { sha256: hashApiKey("one"), tier: "pro" },
          { sha256: hashApiKey("two"), tier: "pro" },
        ],
      },
      d
    );
    const after = parseConfig(
      {
        routes: [{ id: "a", path: "/a", limit: 50 }, { id: "c", path: "/c" }],
        apiKeys: [
          { sha256: hashApiKey("one"), tier: "partner" },
          { sha256: hashApiKey("three"), tier: "pro" },
        ],
      },
      d
    );
    const changes = diffConfigs(before, after);
    assert.ok(changes.some((c) => c.startsWith("~ route a:") && c.includes("5/10s") && c.includes("50/10s")));
    assert.ok(changes.some((c) => c.startsWith("+ route c:")));
    assert.ok(changes.includes("- route b"));
    assert.ok(changes.includes("~ api keys: 1 added, 1 removed, 1 moved to another tier"));
    assert.ok(!changes.join("\n").includes(hashApiKey("one")), "key hashes must not be logged");
  });
});
