// Tests for signing keys fetched from an identity provider (JWKS URL or
// OpenID Connect discovery). The unit parts inject a fake fetch and a fake
// clock, so nothing touches the network. The end-to-end part runs the real
// gateway in-process against a real Redis, with a real local HTTP server
// playing the identity provider.
//
// The promises under test: tokens verify against the IdP's published keys,
// selected by kid; a rotation is picked up by one refetch, never one per
// request; made-up kids cannot make the gateway hammer the IdP; an IdP outage
// keeps the last good keys, and before any keys exist it is a 503, not a 401;
// a discovery document cannot point trust at another issuer; and http is
// refused for anything but localhost.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import express from "express";
import { Redis } from "ioredis";
import { ConfigError, configVersion, parseConfig } from "../src/config.js";
import { diffConfigs } from "../src/configReload.js";
import { createGateway } from "../src/gateway.js";
import { JwtVerifier } from "../src/jwt.js";
import { JwksSource, MAX_JWKS_BYTES, jwksUrlProblem, parseJwks } from "../src/jwks.js";
import { closeRedis } from "../src/redis.js";
import { signJwt } from "./helpers/signJwt.js";

const now = () => Math.floor(Date.now() / 1000);
const rsaA = generateKeyPairSync("rsa", { modulusLength: 2048 });
const rsaB = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });

const jwk = (key: KeyObject, kid?: string, extra: Record<string, unknown> = {}) => ({
  ...(key.export({ format: "jwk" }) as Record<string, unknown>),
  ...(kid ? { kid } : {}),
  use: "sig",
  ...extra,
});

/** A fake fetch serving whatever `routes` currently holds, counting calls per URL. */
function fakeIdp(routes: Record<string, unknown>) {
  const calls: Record<string, number> = {};
  const options: RequestInit[] = [];
  let down = false;
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls[url] = (calls[url] ?? 0) + 1;
    if (init) options.push(init);
    if (down) throw new TypeError("fetch failed");
    if (!(url in routes)) return new Response("not found", { status: 404 });
    const body = routes[url];
    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return {
    impl,
    calls,
    options,
    setDown(v: boolean) {
      down = v;
    },
  };
}

const JWKS_URL = "https://idp.test/.well-known/jwks.json";
const quietLog = () => {};

function source(fetchImpl: typeof fetch, extra: Partial<ConstructorParameters<typeof JwksSource>[0]> = {}) {
  return new JwksSource({ url: JWKS_URL, cacheSeconds: 600, fetchImpl, logError: quietLog, ...extra });
}

function verifierFor(jwks: JwksSource) {
  return new JwtVerifier({
    algorithms: ["RS256", "ES256"],
    jwks,
    issuer: "https://idp.test",
    clockToleranceSeconds: 30,
    requireExp: true,
  });
}

const rs = (key: KeyObject, kid: string | undefined, sub = "u1") =>
  signJwt({ sub, iss: "https://idp.test", exp: now() + 300 }, "RS256", key, kid ? { kid } : {});

describe("parseJwks", () => {
  it("keeps RSA and EC signature keys and skips everything else", () => {
    const { keys, skipped } = parseJwks({
      keys: [
        jwk(rsaA.publicKey, "a"),
        jwk(ec.publicKey, "e"),
        { kty: "oct", k: "c2VjcmV0", kid: "hmac" },
        jwk(rsaB.publicKey, "enc", { use: "enc" }),
        { kty: "RSA", n: "not-a-key", e: "AQAB", kid: "broken" },
        "nonsense",
      ],
    });
    assert.deepEqual(keys.map((k) => k.kid), ["a", "e"]);
    assert.equal(skipped, 4);
  });

  it("skips RSA keys shorter than 2048 bits (RFC 7518 section 3.3)", () => {
    const weak = generateKeyPairSync("rsa", { modulusLength: 1024 });
    const { keys, skipped } = parseJwks({ keys: [jwk(weak.publicKey, "weak"), jwk(rsaA.publicKey, "ok")] });
    assert.deepEqual(keys.map((k) => k.kid), ["ok"]);
    assert.equal(skipped, 1);
  });

  it("uses only the public part of a JWK that also carries private members", () => {
    const full = rsaA.privateKey.export({ format: "jwk" }) as Record<string, unknown>;
    const { keys } = parseJwks({ keys: [{ ...full, kid: "p" }] });
    assert.equal(keys[0].key.type, "public");
  });

  it("refuses documents that are not a JWKS or have too many keys", () => {
    assert.throws(() => parseJwks({ nope: [] }), /not a JWKS/);
    assert.throws(() => parseJwks({ keys: Array.from({ length: 101 }, () => jwk(rsaA.publicKey)) }), /max 100/);
  });
});

describe("jwksUrlProblem", () => {
  it("requires https, except on loopback", () => {
    assert.equal(jwksUrlProblem("https://idp.example.com/jwks"), undefined);
    assert.equal(jwksUrlProblem("http://localhost:9100/jwks.json"), undefined);
    assert.equal(jwksUrlProblem("http://127.0.0.1:9100/jwks.json"), undefined);
    assert.match(jwksUrlProblem("http://idp.example.com/jwks") ?? "", /must use https/);
    assert.match(jwksUrlProblem("ftp://idp.example.com/jwks") ?? "", /must use https/);
    assert.match(jwksUrlProblem("not a url") ?? "", /not a valid URL/);
  });
});

describe("JwtVerifier with a JWKS source", () => {
  it("fetches keys on first use and verifies by kid, refusing redirects", async () => {
    const idp = fakeIdp({ [JWKS_URL]: { keys: [jwk(rsaA.publicKey, "a"), jwk(rsaB.publicKey, "b")] } });
    const v = verifierFor(source(idp.impl));
    const result = await v.verifyAsync(rs(rsaB.privateKey, "b"));
    assert.ok(result.ok);
    assert.equal(idp.calls[JWKS_URL], 1);
    assert.equal(idp.options[0].redirect, "error");
    // A token naming key "a" but signed by key "b" fails: kid selects the key.
    assert.deepEqual(await v.verifyAsync(rs(rsaB.privateKey, "a", "u2")), { ok: false, reason: "signature" });
    assert.equal(idp.calls[JWKS_URL], 1, "a known kid never triggers a refetch");
  });

  it("verifies a token without a kid against every published key", async () => {
    const idp = fakeIdp({ [JWKS_URL]: { keys: [jwk(rsaA.publicKey), jwk(ec.publicKey)] } });
    const v = verifierFor(source(idp.impl));
    assert.ok((await v.verifyAsync(signJwt({ sub: "x", iss: "https://idp.test", exp: now() + 60 }, "ES256", ec.privateKey))).ok);
  });

  it("respects a JWK's own alg: an RS256-only key does not verify RS384", async () => {
    const idp = fakeIdp({ [JWKS_URL]: { keys: [jwk(rsaA.publicKey, "a", { alg: "RS256" })] } });
    const v = new JwtVerifier({
      algorithms: ["RS256", "RS384"],
      jwks: source(idp.impl),
      clockToleranceSeconds: 0,
      requireExp: false,
    });
    const t384 = signJwt({ sub: "x" }, "RS384", rsaA.privateKey, { kid: "a" });
    assert.deepEqual(await v.verifyAsync(t384), { ok: false, reason: "signature" });
  });

  it("picks up a rotated key with exactly one refetch, then throttles made-up kids", async () => {
    let clock = 1_000_000;
    const routes: Record<string, unknown> = { [JWKS_URL]: { keys: [jwk(rsaA.publicKey, "a")] } };
    const idp = fakeIdp(routes);
    const jwks = source(idp.impl, { now: () => clock, minRefreshSeconds: 30 });
    const v = verifierFor(jwks);
    await jwks.refresh(); // boot prefetch
    assert.ok((await v.verifyAsync(rs(rsaA.privateKey, "a"))).ok);

    // IdP rotates; the very next token with the new kid works.
    routes[JWKS_URL] = { keys: [jwk(rsaB.publicKey, "b"), jwk(rsaA.publicKey, "a")] };
    clock += 1000;
    assert.ok((await v.verifyAsync(rs(rsaB.privateKey, "b"))).ok);
    assert.equal(idp.calls[JWKS_URL], 2);

    // An attacker's stream of unknown kids: no further fetches inside the interval.
    for (let i = 0; i < 20; i++) {
      assert.deepEqual(await v.verifyAsync(rs(rsaB.privateKey, `fake-${i}`, `x${i}`)), { ok: false, reason: "signature" });
    }
    assert.equal(idp.calls[JWKS_URL], 2);
    clock += 31_000;
    await v.verifyAsync(rs(rsaB.privateKey, "fake-late", "late"));
    assert.equal(idp.calls[JWKS_URL], 3, "one more fetch once the interval has passed");
  });

  it("shares one fetch between concurrent requests", async () => {
    const idp = fakeIdp({ [JWKS_URL]: { keys: [jwk(rsaA.publicKey, "a")] } });
    const v = verifierFor(source(idp.impl));
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => v.verifyAsync(rs(rsaA.privateKey, "a", `c${i}`))));
    assert.ok(results.every((r) => r.ok));
    assert.equal(idp.calls[JWKS_URL], 1);
  });

  it("refreshes a stale set in the background and keeps old keys if the IdP is down", async () => {
    let clock = 1_000_000;
    const idp = fakeIdp({ [JWKS_URL]: { keys: [jwk(rsaA.publicKey, "a")] } });
    const jwks = source(idp.impl, { now: () => clock, cacheSeconds: 60 });
    const v = verifierFor(jwks);
    await jwks.refresh();
    idp.setDown(true);
    clock += 61_000; // stale
    // Served from the stale set immediately; the refresh runs behind it and fails.
    assert.ok((await v.verifyAsync(rs(rsaA.privateKey, "a", "stale"))).ok);
    await jwks.refresh();
    assert.equal(jwks.status().keys, 1, "last good keys kept");
    assert.match(jwks.status().lastError ?? "", /fetch failed/);
    assert.ok((await v.verifyAsync(rs(rsaA.privateKey, "a", "still"))).ok);
  });

  it("reports keys_unavailable (not a signature failure) when no keys could ever be fetched", async () => {
    const idp = fakeIdp({});
    idp.setDown(true);
    const v = verifierFor(source(idp.impl));
    assert.deepEqual(await v.verifyAsync(rs(rsaA.privateKey, "a")), { ok: false, reason: "keys_unavailable" });
  });

  it("refuses an oversized response even without a Content-Length", async () => {
    const big = `{"keys":[],"pad":"${"x".repeat(MAX_JWKS_BYTES)}"}`;
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(big));
        c.close();
      },
    });
    const impl = (async () => new Response(stream)) as typeof fetch;
    const jwks = source(impl);
    await jwks.refresh();
    assert.match(jwks.status().lastError ?? "", /larger than/);
  });
});

describe("OpenID Connect discovery", () => {
  const ISSUER = "https://idp.test";
  const DISCOVERY = `${ISSUER}/.well-known/openid-configuration`;

  it("finds the JWKS URL from the issuer's discovery document", async () => {
    const idp = fakeIdp({
      [DISCOVERY]: { issuer: ISSUER, jwks_uri: "https://keys.idp.test/jwks" },
      "https://keys.idp.test/jwks": { keys: [jwk(rsaA.publicKey, "a")] },
    });
    const jwks = new JwksSource({ discoveryIssuer: ISSUER, cacheSeconds: 600, fetchImpl: idp.impl, logError: quietLog });
    assert.ok((await verifierFor(jwks).verifyAsync(rs(rsaA.privateKey, "a"))).ok);
    assert.equal(jwks.description, "discovery:https://idp.test");
  });

  it("refuses a discovery document that names a different issuer", async () => {
    const idp = fakeIdp({
      [DISCOVERY]: { issuer: "https://evil.test", jwks_uri: "https://evil.test/jwks" },
      "https://evil.test/jwks": { keys: [jwk(rsaA.publicKey, "a")] },
    });
    const jwks = new JwksSource({ discoveryIssuer: ISSUER, cacheSeconds: 600, fetchImpl: idp.impl, logError: quietLog });
    assert.deepEqual(await verifierFor(jwks).verifyAsync(rs(rsaA.privateKey, "a")), { ok: false, reason: "keys_unavailable" });
    assert.match(jwks.status().lastError ?? "", /does not match the configured issuer/);
    assert.equal(idp.calls["https://evil.test/jwks"], undefined, "keys from the other issuer are never fetched");
  });

  it("refuses a discovered jwks_uri over plain http", async () => {
    const idp = fakeIdp({ [DISCOVERY]: { issuer: ISSUER, jwks_uri: "http://idp.test/jwks" } });
    const jwks = new JwksSource({ discoveryIssuer: ISSUER, cacheSeconds: 600, fetchImpl: idp.impl, logError: quietLog });
    await jwks.refresh();
    assert.match(jwks.status().lastError ?? "", /jwks_uri must use https/);
  });
});

describe("jwt config with jwksUrl / oidcDiscovery", () => {
  const defaults = { upstream: "http://localhost:9000", limit: 5, windowSeconds: 60 };
  const route = { path: "/a", limitBy: { jwtClaim: "sub" } };
  const problemsOf = (raw: unknown): string => {
    try {
      parseConfig(raw, defaults);
      return "";
    } catch (err) {
      assert.ok(err instanceof ConfigError);
      return err.message;
    }
  };

  it("accepts a JWKS URL or discovery, and needs one of them (or PEM files) for RS/ES", () => {
    assert.equal(problemsOf({ jwt: { algorithms: ["RS256"], jwksUrl: JWKS_URL }, routes: [route] }), "");
    assert.equal(problemsOf({ jwt: { algorithms: ["RS256"], issuer: "https://idp.test", oidcDiscovery: true }, routes: [route] }), "");
    assert.match(
      problemsOf({ jwt: { algorithms: ["RS256"] }, routes: [route] }),
      /one of jwt\.jwksUrl, jwt\.oidcDiscovery or jwt\.publicKeyFiles is required/
    );
  });

  it("rejects insecure or contradictory settings with a clear message", () => {
    assert.match(problemsOf({ jwt: { algorithms: ["RS256"], jwksUrl: "http://idp.test/jwks" }, routes: [route] }), /jwt\.jwksUrl must use https/);
    assert.match(problemsOf({ jwt: { algorithms: ["RS256"], oidcDiscovery: true }, routes: [route] }), /oidcDiscovery needs jwt\.issuer/);
    assert.match(
      problemsOf({ jwt: { algorithms: ["RS256"], issuer: "http://idp.test", oidcDiscovery: true }, routes: [route] }),
      /jwt\.issuer must use https/
    );
    assert.match(
      problemsOf({ jwt: { algorithms: ["RS256"], issuer: "https://idp.test", oidcDiscovery: true, jwksUrl: JWKS_URL }, routes: [route] }),
      /either jwt\.jwksUrl or jwt\.oidcDiscovery, not both/
    );
    assert.match(
      problemsOf({ jwt: { algorithms: ["HS256"], secretEnv: "X_SECRET", jwksUrl: JWKS_URL }, routes: [route] }),
      /jwksUrl is set but jwt\.algorithms has no RS or ES algorithm/
    );
    assert.match(
      problemsOf({ jwt: { algorithms: ["RS256"], jwksUrl: JWKS_URL, jwksCacheSeconds: 5 }, routes: [route] }),
      /jwksCacheSeconds must be an integer from 30 to 86400/
    );
  });

  it("puts the key source in the config version and reload diff", () => {
    const a = parseConfig({ jwt: { algorithms: ["RS256"], jwksUrl: JWKS_URL }, routes: [route] }, defaults);
    const b = parseConfig({ jwt: { algorithms: ["RS256"], jwksUrl: "https://idp2.test/jwks" }, routes: [route] }, defaults);
    assert.notEqual(configVersion(a), configVersion(b));
    assert.match(diffConfigs(a, b).join("\n"), /"jwks":"https:\/\/idp2\.test\/jwks"/);
  });
});

describe("gateway end to end with a JWKS identity provider", () => {
  const run = `${process.pid}-${Date.now()}`.slice(-10);
  const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { maxRetriesPerRequest: 1 });
  const servers: http.Server[] = [];
  let keys: unknown[] = [jwk(rsaA.publicKey, "a")];
  let jwksHits = 0;
  let idpUrl = "";
  let upstreamUrl = "";

  async function listen(app: express.Express): Promise<string> {
    const server = http.createServer(app);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }

  const gatewayFor = async (jwt: Record<string, unknown>) => {
    const config = parseConfig(
      {
        defaults: { upstream: upstreamUrl, algorithm: "fixed-window", limit: 2, windowSeconds: 60 },
        jwt: { algorithms: ["RS256"], ...jwt },
        routes: [{ id: `jwks-${run}`, path: "/me", limitBy: { jwtClaim: "sub" }, requireIdentity: true }],
      },
      { upstream: upstreamUrl, limit: 2, windowSeconds: 60 }
    );
    const gateway = createGateway({
      config,
      instanceId: "jwks-test",
      trustProxy: false,
      upstreamTimeoutMs: 2000,
      redis,
      isRedisReady: () => true,
      redisStatus: () => "ready",
      isShuttingDown: () => false,
    });
    return { gateway, url: await listen(gateway) };
  };

  before(async () => {
    const upstream = express();
    upstream.use((_req, res) => res.json({ ok: true }));
    upstreamUrl = await listen(upstream);
    const idp = express();
    idp.get("/jwks.json", (_req, res) => {
      jwksHits++;
      res.json({ keys });
    });
    idpUrl = await listen(idp);
  });

  after(async () => {
    for (const s of servers) await new Promise<void>((resolve) => s.close(() => resolve()));
    await redis.quit();
    await closeRedis();
  });

  const call = async (url: string, token: string) => {
    const res = await fetch(`${url}/me`, { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, body: (await res.json()) as Record<string, unknown>, headers: res.headers };
  };

  it("limits per verified sub using the IdP's keys, and shows them in /health", async () => {
    const { url } = await gatewayFor({ jwksUrl: `${idpUrl}/jwks.json` });
    const t = signJwt({ sub: `ann-${run}`, exp: now() + 60 }, "RS256", rsaA.privateKey, { kid: "a" });
    assert.deepEqual([(await call(url, t)).status, (await call(url, t)).status, (await call(url, t)).status], [200, 200, 429]);
    const health = (await (await fetch(`${url}/health`)).json()) as { jwks: { keys: number; source: string } };
    assert.equal(health.jwks.keys, 1);
    assert.equal(health.jwks.source, `${idpUrl}/jwks.json`);
    assert.ok(!JSON.stringify(health).includes('"n"'), "no key material in /health");
  });

  it("keeps cached keys across a config reload with the same source", async () => {
    const { gateway, url } = await gatewayFor({ jwksUrl: `${idpUrl}/jwks.json` });
    const t = signJwt({ sub: `ben-${run}`, exp: now() + 60 }, "RS256", rsaA.privateKey, { kid: "a" });
    assert.equal((await call(url, t)).status, 200);
    const hits = jwksHits;
    const next = parseConfig(
      {
        defaults: { upstream: upstreamUrl, algorithm: "fixed-window", limit: 5, windowSeconds: 60 },
        jwt: { algorithms: ["RS256"], jwksUrl: `${idpUrl}/jwks.json` },
        routes: [{ id: `jwks-${run}`, path: "/me", limitBy: { jwtClaim: "sub" }, requireIdentity: true }],
      },
      { upstream: upstreamUrl, limit: 5, windowSeconds: 60 }
    );
    gateway.applyConfig(next);
    assert.equal((await call(url, t)).status, 200);
    assert.equal(jwksHits, hits, "a reload that keeps the JWKS URL does not refetch");
  });

  it("answers 503 with Retry-After, not 401, when the IdP's keys cannot be fetched", async () => {
    const { url } = await gatewayFor({ jwksUrl: `${idpUrl}/missing.json` });
    const t = signJwt({ sub: `cat-${run}`, exp: now() + 60 }, "RS256", rsaA.privateKey, { kid: "a" });
    const res = await call(url, t);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("retry-after"), "5");
    assert.match(String(res.body.message), /signing keys could not be fetched/);
    const metrics = await (await fetch(`${url}/metrics`)).text();
    assert.match(metrics, /gateway_jwt_rejections_total\{route="jwks-[^"]+",reason="keys_unavailable"\} \d/);
    assert.match(metrics, /gateway_requests_total\{[^}]*outcome="identity_unavailable"/);
  });

  it("still gives a forged token a 401 once keys are loaded", async () => {
    keys = [jwk(rsaA.publicKey, "a")];
    const { url } = await gatewayFor({ jwksUrl: `${idpUrl}/jwks.json` });
    const forged = signJwt({ sub: `dan-${run}`, exp: now() + 60 }, "RS256", rsaB.privateKey, { kid: "a" });
    const res = await call(url, forged);
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate") ?? "", /invalid_token/);
  });
});
