// End-to-end tests for per-route client identity (limitBy), run in-process
// against a real Redis: the real gateway app in front of a real upstream.
// What's under test is the behaviour a user configures: limits that follow a
// user (JWT sub) or a tenant (header) instead of an IP, tiers chosen by a
// verified token's plan claim, and 401s for tokens that do not verify.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { Redis } from "ioredis";
import { ConfigError, configVersion, parseConfig, type ParseOptions } from "../src/config.js";
import { diffConfigs } from "../src/configReload.js";
import { createGateway, describeRoutes } from "../src/gateway.js";
import { hashApiKey } from "../src/policy.js";
import { closeRedis } from "../src/redis.js";
import { signJwt } from "./helpers/signJwt.js";

const run = `${process.pid}-${Date.now()}`.slice(-10);
const SECRET = `identity-test-secret-${"x".repeat(32)}`;
const env = { GATEWAY_JWT_SECRET: SECRET };
const defaults = { upstream: "http://localhost:9000", limit: 3, windowSeconds: 60 };
const now = () => Math.floor(Date.now() / 1000);
const token = (claims: Record<string, unknown>) =>
  signJwt({ exp: now() + 300, iss: "https://idp.test", ...claims }, "HS256", Buffer.from(SECRET));

const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { maxRetriesPerRequest: 1 });
const servers: http.Server[] = [];
async function listen(app: express.Express): Promise<string> {
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

let gatewayUrl: string;
const PRO_API_KEY = `pro-${run}`;

before(async () => {
  const upstream = express();
  upstream.use((req, res) => res.json({ path: req.url }));
  const upstreamUrl = await listen(upstream);

  const config = parseConfig(
    {
      defaults: { upstream: upstreamUrl, limit: 2, windowSeconds: 60, algorithm: "fixed-window" },
      jwt: {
        algorithms: ["HS256"],
        secretEnv: "GATEWAY_JWT_SECRET",
        issuer: "https://idp.test",
        tierClaim: "plan",
        tiers: ["pro"],
      },
      routes: [
        { id: `user-${run}`, path: "/user", limitBy: { jwtClaim: "sub" }, requireIdentity: true, tiers: { pro: { limit: 4 } } },
        { id: `org-${run}`, path: "/org", limitBy: { jwtClaim: "org.id" } },
        { id: `tenant-${run}`, path: "/tenant", limitBy: { header: "X-Tenant-Id" }, requireIdentity: true },
        { id: `ip-${run}`, path: "/ip", limitBy: "ip" },
        { id: `auto-${run}`, path: "/auto" },
      ],
      apiKeys: [{ name: "pro", sha256: hashApiKey(PRO_API_KEY), tier: "pro" }],
    },
    { ...defaults, upstream: upstreamUrl },
    "inline",
    { env }
  );
  gatewayUrl = await listen(
    createGateway({
      config,
      instanceId: "identity-test",
      trustProxy: false,
      upstreamTimeoutMs: 2000,
      redis,
      isRedisReady: () => true,
      redisStatus: () => "ready",
      isShuttingDown: () => false,
    })
  );
});

after(async () => {
  for (const s of servers) await new Promise<void>((resolve) => s.close(() => resolve()));
  await redis.quit();
  await closeRedis();
});

async function statuses(p: string, headers: Record<string, string>, n: number): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const res = await fetch(`${gatewayUrl}${p}`, { headers });
    await res.arrayBuffer();
    out.push(res.status);
  }
  return out;
}

describe("limitBy jwtClaim", () => {
  it("gives each verified user their own budget, whatever IP they share", async () => {
    // Every request here comes from 127.0.0.1. Keyed by IP, alice would have
    // used up bob's budget; keyed by sub they are separate people.
    const alice = { Authorization: `Bearer ${token({ sub: `alice-${run}` })}` };
    const bob = { Authorization: `Bearer ${token({ sub: `bob-${run}` })}` };
    assert.deepEqual(await statuses("/user/x", alice, 3), [200, 200, 429]);
    assert.deepEqual(await statuses("/user/x", bob, 2), [200, 200]);
    // A sub is personal data. It may sit in a Redis key until the window
    // expires, but it must never become a metric label.
    const metrics = await (await fetch(`${gatewayUrl}/metrics`)).text();
    assert.ok(!metrics.includes(`alice-${run}`), "user ids must not appear in /metrics");
  });

  it("follows the user across tokens: a fresh token is not a fresh budget", async () => {
    const sub = `carol-${run}`;
    assert.deepEqual(await statuses("/user/x", { Authorization: `Bearer ${token({ sub, jti: "1" })}` }, 2), [200, 200]);
    assert.deepEqual(await statuses("/user/x", { Authorization: `Bearer ${token({ sub, jti: "2" })}` }, 1), [429]);
  });

  it("uses the verified plan claim to pick the tier, and reports it", async () => {
    const res = await fetch(`${gatewayUrl}/user/x`, {
      headers: { Authorization: `Bearer ${token({ sub: `dave-${run}`, plan: "pro" })}` },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-ratelimit-tier"), "pro");
    assert.equal(res.headers.get("ratelimit-limit"), "4");
  });

  it("treats an unknown plan value as the default tier, so a token cannot invent tiers", async () => {
    const res = await fetch(`${gatewayUrl}/user/x`, {
      headers: { Authorization: `Bearer ${token({ sub: `erin-${run}`, plan: "platinum-unlimited" })}` },
    });
    assert.equal(res.headers.get("ratelimit-limit"), "2");
    assert.equal(res.headers.get("x-ratelimit-tier"), null);
  });

  it("ignores the API key's tier on a JWT route: the token decides", async () => {
    const res = await fetch(`${gatewayUrl}/user/x`, {
      headers: { Authorization: `Bearer ${token({ sub: `fay-${run}` })}`, "X-API-Key": PRO_API_KEY },
    });
    assert.equal(res.headers.get("ratelimit-limit"), "2");
  });

  it("returns 401 with an RFC 6750 challenge for expired, forged or wrong-issuer tokens, and counts why", async () => {
    const expired = signJwt({ sub: "x", exp: now() - 3600, iss: "https://idp.test" }, "HS256", Buffer.from(SECRET));
    const forged = signJwt({ sub: "x", exp: now() + 60, iss: "https://idp.test" }, "HS256", Buffer.from("w".repeat(40)));
    const wrongIssuer = signJwt({ sub: "x", exp: now() + 60, iss: "https://evil" }, "HS256", Buffer.from(SECRET));
    for (const [t, message] of [
      [expired, "Bearer token has expired"],
      [forged, "Bearer token signature is invalid"],
      [wrongIssuer, "Bearer token was issued by an issuer this gateway does not accept"],
    ]) {
      const res = await fetch(`${gatewayUrl}/user/x`, { headers: { Authorization: `Bearer ${t}` } });
      assert.equal(res.status, 401);
      assert.match(res.headers.get("www-authenticate") ?? "", /^Bearer error="invalid_token"/);
      assert.equal(((await res.json()) as { message: string }).message, message);
    }
    const metrics = await (await fetch(`${gatewayUrl}/metrics`)).text();
    for (const reason of ["expired", "signature", "issuer"]) {
      assert.match(metrics, new RegExp(`gateway_jwt_rejections_total\\{route="user-${run}",reason="${reason}"\\} 1`));
    }
  });

  it("requires a token when requireIdentity is set, and falls back to IP when it is not", async () => {
    const res = await fetch(`${gatewayUrl}/user/x`);
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("www-authenticate"), "Bearer");
    // /org has no requireIdentity: no token means "count me by IP".
    assert.equal((await fetch(`${gatewayUrl}/org/x`)).status, 200);
  });

  it("still refuses a bad token on a route that would fall back to IP", async () => {
    const res = await fetch(`${gatewayUrl}/org/x`, { headers: { Authorization: "Bearer not.a.token" } });
    assert.equal(res.status, 401);
  });

  it("can key on a nested claim, so a whole organisation shares one budget", async () => {
    const org = `acme-${run}`;
    const u1 = { Authorization: `Bearer ${token({ sub: "u1", org: { id: org } })}` };
    const u2 = { Authorization: `Bearer ${token({ sub: "u2", org: { id: org } })}` };
    assert.deepEqual(await statuses("/org/x", u1, 2), [200, 200]);
    assert.deepEqual(await statuses("/org/x", u2, 1), [429], "a different user in the same org shares the budget");
  });
});

describe("limitBy header and ip", () => {
  it("limits per tenant header and rejects requests without it", async () => {
    const a = { "X-Tenant-Id": `tenant-a-${run}` };
    const b = { "X-Tenant-Id": `tenant-b-${run}` };
    assert.deepEqual(await statuses("/tenant/x", a, 3), [200, 200, 429]);
    assert.deepEqual(await statuses("/tenant/x", b, 1), [200]);
    const missing = await fetch(`${gatewayUrl}/tenant/x`);
    assert.equal(missing.status, 401);
    assert.equal(((await missing.json()) as { message: string }).message, "This route requires a x-tenant-id header");
  });

  it('"ip" ignores API keys: rotating keys does not buy a new budget', async () => {
    const r1 = await statuses("/ip/x", { "X-API-Key": `k1-${run}` }, 2);
    const r2 = await statuses("/ip/x", { "X-API-Key": `k2-${run}` }, 1);
    assert.deepEqual([...r1, ...r2], [200, 200, 429]);
  });

  it('"auto" (the default) keeps the original behaviour: one budget per API key', async () => {
    const r1 = await statuses("/auto/x", { "X-API-Key": `k1-${run}` }, 2);
    const r2 = await statuses("/auto/x", { "X-API-Key": `k2-${run}` }, 1);
    assert.deepEqual([...r1, ...r2], [200, 200, 200]);
  });
});

describe("limitBy config validation", () => {
  const problemsOf = (raw: unknown, options: ParseOptions = { env }): string => {
    try {
      parseConfig(raw, defaults, "inline", options);
    } catch (err) {
      assert.ok(err instanceof ConfigError);
      return (err as Error).message;
    }
    assert.fail("expected the config to be rejected");
  };
  const hs = { algorithms: ["HS256"], secretEnv: "GATEWAY_JWT_SECRET" };

  it("rejects a JWT route with no jwt section, and malformed limitBy values", () => {
    const msg = problemsOf({
      routes: [
        { path: "/a", limitBy: { jwtClaim: "sub" } },
        { path: "/b", limitBy: "everyone" },
        { path: "/c", limitBy: { header: "Authorization" } },
        { path: "/d", limitBy: { header: "bad header" } },
      ],
    });
    assert.match(msg, /routes\[0\]\.limitBy limits by a JWT claim, but the config has no top-level "jwt" section/);
    assert.match(msg, /routes\[1\]\.limitBy must be "auto", "ip"/);
    assert.match(msg, /routes\[2\]\.limitBy\.header "Authorization" cannot be used/);
    assert.match(msg, /routes\[3\]\.limitBy\.header must be a header name/);
  });

  it("never takes a secret from the file, and checks the env secret's length", () => {
    assert.match(problemsOf({ jwt: { ...hs, secret: "inline" }, routes: [{ path: "/a" }] }), /jwt\.secret is not allowed/);
    assert.match(
      problemsOf({ jwt: hs, routes: [{ path: "/a" }] }, { env: { GATEWAY_JWT_SECRET: "short" } }),
      /at least 32 bytes/
    );
    assert.match(problemsOf({ jwt: hs, routes: [{ path: "/a" }] }, { env: {} }), /GATEWAY_JWT_SECRET, which is not set/);
  });

  it('refuses "none" and requires keys that match the algorithms', () => {
    assert.match(problemsOf({ jwt: { algorithms: ["none"] }, routes: [{ path: "/a" }] }), /"none" is never allowed/);
    assert.match(problemsOf({ jwt: { algorithms: ["RS256"] }, routes: [{ path: "/a" }] }), /publicKeyFiles is required/);
    assert.match(
      problemsOf({ jwt: { ...hs, tierClaim: "plan" }, routes: [{ path: "/a" }] }),
      /jwt\.tierClaim is set but jwt\.tiers is empty/
    );
  });

  it("loads public keys relative to the config file and puts only their fingerprint in the version", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gw-keys-"));
    try {
      const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
      writeFileSync(path.join(dir, "idp.pem"), publicKey.export({ type: "spki", format: "pem" }) as string);
      const raw = { jwt: { algorithms: ["RS256"], publicKeyFiles: ["idp.pem"] }, routes: [{ path: "/a", limitBy: { jwtClaim: "sub" } }] };
      const config = parseConfig(raw, defaults, "file", { baseDir: dir });
      assert.equal(config.jwt?.summary.publicKeyFingerprints.length, 1);
      assert.match(describeRoutes(config)[0], /per JWT sub \(else IP\)/);

      // An EC key where only RS256 is allowed is refused, naming the file.
      const { publicKey: ecKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
      writeFileSync(path.join(dir, "ec.pem"), ecKey.export({ type: "spki", format: "pem" }) as string);
      assert.match(
        problemsOf({ jwt: { algorithms: ["RS256"], publicKeyFiles: ["ec.pem"] }, routes: [{ path: "/a" }] }, { env, baseDir: dir }),
        /is an EC key but jwt\.algorithms allows no ES algorithm/
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never puts the HMAC secret in the version or the reload diff", () => {
    const a = parseConfig({ jwt: hs, routes: [{ path: "/a", limitBy: { jwtClaim: "sub" } }] }, defaults, "x", { env });
    const b = parseConfig(
      { jwt: { ...hs, issuer: "https://idp.test" }, routes: [{ path: "/a", limitBy: { jwtClaim: "sub" }, requireIdentity: true }] },
      defaults,
      "x",
      { env }
    );
    assert.notEqual(configVersion(a), configVersion(b));
    const diff = diffConfigs(a, b).join("\n");
    assert.match(diff, /by:jwt:sub!/);
    assert.match(diff, /~ jwt: .*"issuer":"https:\/\/idp\.test"/);
    assert.ok(!diff.includes(SECRET), "secret must never be printed");
    assert.ok(!JSON.stringify(a.jwt?.summary).includes(SECRET));
  });

  it("warns that a header identity is only as trustworthy as whoever sets it", () => {
    const config = parseConfig({ routes: [{ path: "/a", limitBy: { header: "X-Tenant-Id" } }] }, defaults);
    assert.match(config.warnings.join("\n"), /limitBy header "x-tenant-id" is only as trustworthy/);
  });
});
