// Integration test: proves live reload works on a real gateway process, via
// a real SIGHUP, under continuous load, without dropping a request.
//
// The in-process tests (test/reload.test.ts) cover the reload logic. This
// covers what they cannot: that src/index.ts actually wires SIGHUP to the
// reloader, and that swapping the route table while requests are flowing
// produces zero connection errors and zero 5xx. A reload that works but
// resets a few connections every time is not something anyone can run in
// production.
//
// Usage: node scripts/hot-reload-test.mjs

import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ROOT, spawnProcess, waitForHealthy, killAll, sleep } from "./lib/harness.mjs";

const UPSTREAM_PORT = 9400;
const GATEWAY_PORT = 8480;
const BASE = `http://localhost:${GATEWAY_PORT}`;
const WORKERS = 8;

const dir = mkdtempSync(path.join(tmpdir(), "gw-hot-reload-"));
const configPath = path.join(dir, "gateway.config.json");
const run = String(Date.now()).slice(-8);

function writeConfig(limit, extra = {}) {
  writeFileSync(
    configPath,
    JSON.stringify({
      defaults: { upstream: `http://localhost:${UPSTREAM_PORT}`, windowSeconds: 60 },
      routes: [
        // Load target: high limit so the load loop measures availability,
        // not rate limiting.
        { id: `load-${run}`, path: "/load", algorithm: "token-bucket", limit: 1_000_000 },
        { id: `probe-${run}`, path: "/probe", algorithm: "fixed-window", limit, ...extra },
      ],
    })
  );
}

async function health() {
  return (await (await fetch(`${BASE}/health`)).json()).config.version;
}

async function waitForVersionChange(from, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await health();
    if (v !== from) return v;
    await sleep(50);
  }
  return from;
}

async function main() {
  writeConfig(2);
  const upstream = spawnProcess("upstream", "src/mockUpstream.ts", { MOCK_UPSTREAM_PORT: String(UPSTREAM_PORT) });
  // node --import tsx rather than the tsx binary, so the signal goes straight
  // to the process running the gateway and not to a wrapper.
  const gateway = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(GATEWAY_PORT),
      UPSTREAM_URL: `http://localhost:${UPSTREAM_PORT}`,
      GATEWAY_CONFIG: configPath,
      INSTANCE_ID: "hot-reload-test",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  gateway.stdout.on("data", (d) => process.stdout.write(`[gateway] ${d}`));
  gateway.stderr.on("data", (d) => process.stderr.write(`[gateway] ${d}`));

  const failures = [];
  try {
    await waitForHealthy(`http://localhost:${UPSTREAM_PORT}/health`);
    await waitForHealthy(`${BASE}/health`);

    // Continuous load for the whole test.
    let stop = false;
    let served = 0;
    const bad = [];
    const workers = Array.from({ length: WORKERS }, async (_, w) => {
      while (!stop) {
        try {
          const res = await fetch(`${BASE}/load/w${w}`, { headers: { "X-API-Key": `load-${w}` } });
          await res.arrayBuffer();
          if (res.status === 200) served++;
          else bad.push(`HTTP ${res.status}`);
        } catch (err) {
          bad.push(err.cause?.code ?? err.message);
        }
      }
    });

    const client = { "X-API-Key": `probe-${run}` };
    const probe = async () => (await fetch(`${BASE}/probe`, { headers: client })).status;

    // 1. Limit 2: third request is rejected.
    const before = [await probe(), await probe(), await probe()];
    if (before.join() !== "200,200,429") failures.push(`limit 2 before reload: got ${before}`);

    // 2. Raise to 5 and SIGHUP: the same client gets more budget right away.
    let version = await health();
    writeConfig(5);
    gateway.kill("SIGHUP");
    const v2 = await waitForVersionChange(version);
    if (v2 === version) failures.push("SIGHUP with a valid config did not change the live version");
    const raised = await probe();
    if (raised !== 200) failures.push(`after raising the limit to 5, expected 200, got ${raised}`);

    // 3. Broken file and SIGHUP: rejected, version unchanged, limit still 5.
    writeFileSync(configPath, '{ "routes": [ ');
    gateway.kill("SIGHUP");
    await sleep(500);
    if ((await health()) !== v2) failures.push("an invalid config replaced the live one");
    const stillServing = await probe();
    if (stillServing !== 200) failures.push(`after a rejected reload expected the old limit (200), got ${stillServing}`);

    // 4. Shadow mode via SIGHUP: over-limit requests are served, not 429.
    writeConfig(1, { mode: "shadow" });
    gateway.kill("SIGHUP");
    await waitForVersionChange(v2);
    const shadow = [await probe(), await probe(), await probe()];
    if (shadow.join() !== "200,200,200") failures.push(`shadow mode should never reject, got ${shadow}`);
    const metrics = await (await fetch(`${BASE}/metrics`)).text();
    if (!new RegExp(`outcome="shadow_rejected",route="probe-${run}"`).test(metrics)) {
      failures.push("shadow_rejected was not counted in /metrics");
    }

    stop = true;
    await Promise.all(workers);

    console.log(`\nload during 3 reloads: ${served} requests served, ${bad.length} failed`);
    if (bad.length) failures.push(`${bad.length} requests failed during reloads: ${[...new Set(bad)].join(", ")}`);
    if (served < 100) failures.push(`only ${served} load requests completed; the load loop did not run`);
  } finally {
    killAll(gateway, upstream);
    rmSync(dir, { recursive: true, force: true });
  }

  if (failures.length) {
    console.error(`\nFAIL:\n${failures.map((f) => `  - ${f}`).join("\n")}`);
    process.exit(1);
  }
  console.log(
    "PASS: SIGHUP applied valid configs live (limit raised, shadow mode on), refused a broken one, " +
      "and no request failed during any reload."
  );
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
