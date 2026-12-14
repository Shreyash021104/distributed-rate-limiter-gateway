// Integration test: a real gateway process verifying tokens from a real
// (local) identity provider found by OpenID Connect discovery, across a key
// rotation, with no restart and no config change.
//
// What it proves, in order:
//  1. The gateway finds the JWKS through <issuer>/.well-known/openid-configuration
//     and limits per verified `sub`.
//  2. After the IdP rotates its signing key, tokens signed with the new key
//     are accepted on the next request (one refetch, triggered by the
//     unknown kid), and a user's budget is NOT reset by the rotation.
//  3. Tokens signed with the previous key keep working while it is published.
//  4. 30 tokens with made-up kids cause at most one extra JWKS fetch.
//  5. A gateway whose IdP is unreachable answers 503 + Retry-After (the
//     token may be fine) instead of 401 (which would log users out).
//
// Usage: node scripts/jwks-rotation-test.mjs

import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ROOT, spawnProcess, waitForHealthy, killAll, findClosedPort } from "./lib/harness.mjs";
import { createDemoIdp } from "./demo-idp.mjs";

const UPSTREAM_PORT = 9500;
const GATEWAY_PORT = 8580;
const DOWN_GATEWAY_PORT = 8581;
const IDP_PORT = 9510;
const run = String(Date.now()).slice(-8);
const dir = mkdtempSync(path.join(tmpdir(), "gw-jwks-"));

function writeConfig(file, issuer) {
  const configPath = path.join(dir, file);
  writeFileSync(
    configPath,
    JSON.stringify({
      defaults: { upstream: `http://localhost:${UPSTREAM_PORT}`, windowSeconds: 60 },
      jwt: { algorithms: ["RS256"], issuer, oidcDiscovery: true },
      routes: [
        { id: `me-${run}`, path: "/me", algorithm: "fixed-window", limit: 3, limitBy: { jwtClaim: "sub" }, requireIdentity: true },
      ],
    })
  );
  return configPath;
}

function startGateway(port, configPath, name) {
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), GATEWAY_CONFIG: configPath, INSTANCE_ID: name },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => process.stdout.write(`[${name}] ${d}`));
  child.stderr.on("data", (d) => process.stderr.write(`[${name}] ${d}`));
  return child;
}

const failures = [];
function check(label, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures.push(label);
}

async function call(port, token) {
  const res = await fetch(`http://localhost:${port}/me/profile`, { headers: { authorization: `Bearer ${token}` } });
  await res.arrayBuffer();
  return res;
}

async function main() {
  const idp = createDemoIdp({ port: IDP_PORT });
  await idp.listen();
  const token = async (sub) => (await fetch(`${idp.issuer}/token?sub=${sub}-${run}`)).text();
  const stats = async () => (await fetch(`${idp.issuer}/stats`)).json();

  const upstream = spawnProcess("upstream", "src/mockUpstream.ts", { MOCK_UPSTREAM_PORT: String(UPSTREAM_PORT) });
  const gateway = startGateway(GATEWAY_PORT, writeConfig("up.json", idp.issuer), "gateway");
  const closed = await findClosedPort();
  const downGateway = startGateway(DOWN_GATEWAY_PORT, writeConfig("down.json", `http://127.0.0.1:${closed}`), "gateway-idp-down");

  try {
    await waitForHealthy(`http://localhost:${UPSTREAM_PORT}/health`);
    await waitForHealthy(`http://localhost:${GATEWAY_PORT}/health`);
    await waitForHealthy(`http://localhost:${DOWN_GATEWAY_PORT}/health`);

    // 1. Discovery + per-user limit.
    const alice1 = await token("alice");
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await call(GATEWAY_PORT, alice1)).status);
    check("alice: 3 allowed then 429 (limit 3 per sub)", codes.join(",") === "200,200,200,429", codes.join(","));
    check("bob has his own budget", (await call(GATEWAY_PORT, await token("bob"))).status === 200);
    const health = await (await fetch(`http://localhost:${GATEWAY_PORT}/health`)).json();
    check("/health reports the fetched keys", health.jwks?.keys === 1 && Boolean(health.jwks?.fetchedAt), JSON.stringify(health.jwks));

    // 2. Rotation, no restart.
    const before = await stats();
    await fetch(`${idp.issuer}/rotate`, { method: "POST" });
    const carolNew = await token("carol");
    const carolStatus = (await call(GATEWAY_PORT, carolNew)).status;
    const after = await stats();
    check("token signed with the rotated key accepted without restart", carolStatus === 200, `status ${carolStatus}`);
    check("rotation cost exactly one JWKS fetch", after.jwks - before.jwks === 1, `${after.jwks - before.jwks} fetches`);
    const aliceNew = (await call(GATEWAY_PORT, await token("alice"))).status;
    check("rotation does not reset alice's budget (new-key token still 429)", aliceNew === 429, `status ${aliceNew}`);

    // 3. Old key still published, old tokens still fine.
    const aliceOld = (await call(GATEWAY_PORT, alice1)).status;
    check("token signed with the previous key still verifies (429 = verified, over budget)", aliceOld === 429, `status ${aliceOld}`);

    // 4. Made-up kids are throttled.
    const s0 = await stats();
    const [, p, s] = carolNew.split(".");
    let unauthorized = 0;
    for (let i = 0; i < 30; i++) {
      const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: `fake-${i}` })).toString("base64url");
      if ((await call(GATEWAY_PORT, `${header}.${p}.${s}`)).status === 401) unauthorized++;
    }
    const s1 = await stats();
    check("30 tokens with unknown kids are all 401", unauthorized === 30, `${unauthorized}/30`);
    check("...and cause at most 1 JWKS fetch", s1.jwks - s0.jwks <= 1, `${s1.jwks - s0.jwks} fetches`);

    // 5. IdP unreachable: 503, not 401.
    const down = await call(DOWN_GATEWAY_PORT, carolNew);
    check(
      "IdP unreachable: 503 with Retry-After, not 401",
      down.status === 503 && down.headers.get("retry-after") === "5",
      `status ${down.status}, retry-after ${down.headers.get("retry-after")}`
    );
    const noToken = await call(DOWN_GATEWAY_PORT, "");
    check("IdP unreachable: a request with no token is still a plain 401", noToken.status === 401, `status ${noToken.status}`);
  } finally {
    killAll(upstream, gateway, downGateway);
    await idp.close();
    rmSync(dir, { recursive: true, force: true });
  }

  if (failures.length) {
    console.error(`\n${failures.length} check(s) failed`);
    process.exit(1);
  }
  console.log("\nAll JWKS checks passed.");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
