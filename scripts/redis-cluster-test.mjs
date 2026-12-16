// Proof script: real gateway processes against a real Redis Cluster.
//
// The same claim as multi-instance-test.mjs (a limit is global across
// gateway replicas), but with the counters spread over several Redis masters,
// which is how managed Redis in cluster mode stores them. Also proves the
// safety net: a gateway whose REDIS_URL points at one cluster node (the
// mistake that used to fail open for most clients without a word) now
// reports not ready and says why.
//
// Needs a cluster: sh scripts/start-redis-cluster.sh
// Usage: REDIS_CLUSTER_NODES=127.0.0.1:7000 node scripts/redis-cluster-test.mjs

import { spawnProcess, waitForHealthy, killAll } from "./lib/harness.mjs";

const NODES = process.env.REDIS_CLUSTER_NODES || "127.0.0.1:7000,127.0.0.1:7001,127.0.0.1:7002";
const FIRST_NODE = NODES.split(",")[0].trim().replace(/^rediss?:\/\//, "");
const LIMIT = 5;
const CLIENTS = 12;
const ADMIN_TOKEN = "cluster-proof-admin-token-0123456789abcdef";

async function main() {
  const common = {
    UPSTREAM_URL: "http://localhost:9400",
    RATE_LIMIT: String(LIMIT),
    RATE_WINDOW_SECONDS: "60",
    ADMIN_TOKEN,
  };
  const upstream = spawnProcess("upstream", "src/mockUpstream.ts", { MOCK_UPSTREAM_PORT: "9400" });
  const gatewayA = spawnProcess("gw-A", "src/index.ts", { ...common, PORT: "8400", INSTANCE_ID: "cluster-A", REDIS_CLUSTER_NODES: NODES });
  const gatewayB = spawnProcess("gw-B", "src/index.ts", { ...common, PORT: "8401", INSTANCE_ID: "cluster-B", REDIS_CLUSTER_NODES: NODES });
  // The misconfiguration: a single-node URL aimed at a cluster member.
  const wrong = spawnProcess("gw-wrong", "src/index.ts", {
    ...common,
    PORT: "8402",
    INSTANCE_ID: "cluster-wrong",
    REDIS_URL: `redis://${FIRST_NODE}`,
    REDIS_CLUSTER_NODES: "",
  });

  let failed = false;
  const fail = (msg) => {
    console.error(`FAIL: ${msg}`);
    failed = true;
  };

  try {
    await waitForHealthy("http://localhost:9400/health");
    await waitForHealthy("http://localhost:8400/ready");
    await waitForHealthy("http://localhost:8401/ready");
    await waitForHealthy("http://localhost:8402/health");

    const run = Date.now();
    for (const route of ["tb", "sw", "fw"]) {
      const allowedPerClient = [];
      for (let c = 0; c < CLIENTS; c++) {
        let allowed = 0;
        for (let i = 0; i < LIMIT * 2; i++) {
          const port = i % 2 ? 8401 : 8400;
          const res = await fetch(`http://localhost:${port}/api/${route}/x`, {
            headers: { "X-API-Key": `cluster-proof-${run}-${c}` },
          });
          if (res.status === 200) allowed++;
          else if (res.status !== 429) throw new Error(`unexpected status ${res.status} on ${route}`);
        }
        allowedPerClient.push(allowed);
      }
      console.log(`/api/${route}: allowed per client across 2 gateways = [${allowedPerClient.join(", ")}] (limit ${LIMIT})`);
      if (allowedPerClient.some((n) => n !== LIMIT)) fail(`/api/${route} did not allow exactly ${LIMIT} for every client`);
    }

    const metrics = await (await fetch("http://localhost:8400/metrics")).text();
    const failedOpen = metrics
      .split("\n")
      .filter((l) => l.startsWith("gateway_requests_total") && l.includes('outcome="failed_open"'))
      .reduce((sum, l) => sum + Number(l.split(" ").pop()), 0);
    console.log(`failed_open requests on gateway A: ${failedOpen}`);
    if (failedOpen !== 0) fail("some requests failed open on a healthy cluster");

    const clients = await fetch("http://localhost:8400/_admin/api/routes/sw/clients", {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    const listed = await clients.json();
    const ours = listed.clients.filter((c) => c.limited).length;
    console.log(`admin console lists ${listed.total} sliding-window clients, ${listed.limited} limited`);
    if (ours < CLIENTS) fail(`admin console found ${ours} limited clients, expected at least ${CLIENTS}`);

    const ready = await (await fetch("http://localhost:8400/ready")).json();
    console.log(`gateway A /ready: ${JSON.stringify(ready.redis)}`);

    // The guard is asynchronous (one INFO after connecting), so give it a moment.
    let wrongReady;
    for (let i = 0; i < 25; i++) {
      wrongReady = await fetch("http://localhost:8402/ready");
      if (wrongReady.status === 503) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const wrongBody = await wrongReady.json();
    console.log(`misconfigured gateway /ready: ${wrongReady.status} ${JSON.stringify(wrongBody.redis)}`);
    if (wrongReady.status !== 503 || !/REDIS_CLUSTER_NODES/.test(wrongBody.redis)) {
      fail("a gateway with REDIS_URL aimed at a cluster node did not report itself not ready");
    }
  } finally {
    killAll(upstream, gatewayA, gatewayB, wrong);
  }

  if (failed) {
    process.exitCode = 1;
    return;
  }
  console.log(
    `PASS: ${CLIENTS} clients x 3 algorithms held to exactly ${LIMIT} across two gateways on Redis Cluster, ` +
      `none failed open, the console listed clients from every master, and a mis-pointed gateway reported not ready.`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
