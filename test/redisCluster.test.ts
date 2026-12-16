// Tests for the Redis Cluster plumbing that do not need a cluster: parsing
// REDIS_CLUSTER_NODES, redacting credentials, the batched reads and SCAN on a
// standalone Redis (which must behave exactly as before), and the check that
// tells a standalone connection apart from a cluster node. The cluster side
// runs in test/cluster.test.ts against a real 3-master cluster in CI.

import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Redis } from "ioredis";
import {
  connectedToClusterNode,
  describeClusterNodes,
  isClusterClient,
  parseClusterNodes,
  readBatch,
  redactRedisUrl,
} from "../src/redisCluster.js";
import { scanKeys } from "../src/limiters/scan.js";
import { closeRedis } from "../src/redis.js";

const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { maxRetriesPerRequest: 1 });
const run = `rc-test-${process.pid}-${Date.now()}`;

after(async () => {
  const keys = await redis.keys(`${run}*`);
  if (keys.length) await redis.del(...keys);
  await redis.quit();
  await closeRedis();
});

describe("REDIS_CLUSTER_NODES parsing", () => {
  it("accepts host:port seeds and defaults the port to 6379", () => {
    const { setting, problem } = parseClusterNodes("10.0.0.1:7000, 10.0.0.2:7001,redis-3");
    assert.equal(problem, undefined);
    assert.deepEqual(setting!.nodes, [
      { host: "10.0.0.1", port: 7000 },
      { host: "10.0.0.2", port: 7001 },
      { host: "redis-3", port: 6379 },
    ]);
    assert.equal(setting!.tls, false);
    assert.equal(setting!.password, undefined);
  });

  it("takes TLS and credentials from rediss:// URLs, as a managed cluster's endpoint gives them", () => {
    const { setting } = parseClusterNodes("rediss://default:s%40cret@clustercfg.example.cache.amazonaws.com:6379");
    assert.deepEqual(setting!.nodes, [{ host: "clustercfg.example.cache.amazonaws.com", port: 6379 }]);
    assert.equal(setting!.tls, true);
    assert.equal(setting!.username, "default");
    assert.equal(setting!.password, "s@cret", "percent-encoded passwords are decoded");
  });

  it("accepts bracketed IPv6 hosts", () => {
    const { setting } = parseClusterNodes("redis://[::1]:7000");
    assert.deepEqual(setting!.nodes, [{ host: "::1", port: 7000 }]);
  });

  it("refuses settings that would connect to the wrong thing or silently ignore part of the URL", () => {
    const cases: [string, RegExp][] = [
      [" , ", /lists no nodes/],
      ["http://10.0.0.1:7000", /redis:\/\/ or rediss:\/\//],
      ["10.0.0.1:99999", /not host:port|valid port/],
      ["redis://10.0.0.1:7000/2", /only has database 0/],
      ["redis://10.0.0.1:7000,rediss://10.0.0.2:7000", /mixes redis:\/\/ and rediss:\/\//],
      ["redis://:a@10.0.0.1:7000,redis://:b@10.0.0.2:7000", /different credentials/],
    ];
    for (const [raw, expected] of cases) {
      const { setting, problem } = parseClusterNodes(raw);
      assert.equal(setting, undefined, raw);
      assert.match(problem ?? "", expected, raw);
    }
  });

  it("allows the same credentials on every seed", () => {
    const { setting, problem } = parseClusterNodes("redis://:pw@a:7000,redis://:pw@b:7001");
    assert.equal(problem, undefined);
    assert.equal(setting!.password, "pw");
  });
});

describe("what gets logged about the Redis target", () => {
  it("never prints a password from REDIS_URL", () => {
    const shown = redactRedisUrl("redis://default:hunter2@redis.internal:6379");
    assert.ok(!shown.includes("hunter2"), shown);
    assert.match(shown, /redis\.internal:6379/);
  });

  it("describes cluster seeds by host and port only", () => {
    const { setting } = parseClusterNodes("rediss://u:topsecret@a:7000,rediss://u:topsecret@b:7001");
    const shown = describeClusterNodes(setting!);
    assert.equal(shown, "rediss cluster seeds a:7000, b:7001");
  });
});

describe("batched reads and SCAN on a standalone Redis", () => {
  it("is not mistaken for a cluster", async () => {
    assert.equal(isClusterClient(redis), false);
    assert.equal(await connectedToClusterNode(redis), false);
  });

  it("returns replies in order, with nil for missing keys, in one pipeline", async () => {
    await redis.set(`${run}:a`, "1");
    await redis.hset(`${run}:h`, "tokens", "2.5", "ts", "10");
    const replies = await readBatch(redis, [
      ["get", `${run}:a`],
      ["get", `${run}:missing`],
      ["hmget", `${run}:h`, "tokens", "ts"],
    ]);
    assert.deepEqual(replies, ["1", null, ["2.5", "10"]]);
    assert.deepEqual(await readBatch(redis, []), []);
  });

  it("surfaces a command error instead of returning a partial answer", async () => {
    await redis.set(`${run}:str`, "x");
    await assert.rejects(readBatch(redis, [["hmget", `${run}:str`, "f"]]), /WRONGTYPE/);
  });

  it("scans with a cap and reports truncation, without repeating keys", async () => {
    for (let i = 0; i < 12; i++) await redis.set(`${run}:scan:${i}`, "1");
    const all = await scanKeys(redis, `${run}:scan:*`, 100);
    assert.equal(all.keys.length, 12);
    assert.equal(new Set(all.keys).size, 12);
    assert.equal(all.truncated, false);
    const capped = await scanKeys(redis, `${run}:scan:*`, 5);
    assert.equal(capped.keys.length, 5);
    assert.equal(capped.truncated, true);
  });
});
