// Tests for JWT verification. Pure: no Redis, no sockets. The contract is
// that a claim is only ever trusted from a token whose signature, algorithm,
// expiry, issuer and audience all check out, and that the two classic JWT
// mistakes ("alg": "none", and verifying an HS256 token with an RSA public
// key used as the HMAC secret) are refused.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { JwtVerifier, bearerToken, claimValue, type JwtAlgorithm } from "../src/jwt.js";
import { b64, signJwt } from "./helpers/signJwt.js";

const SECRET = Buffer.from("a-test-secret-that-is-at-least-32-bytes-long");
const now = Math.floor(Date.now() / 1000);

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const rsa2 = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });

function verifier(overrides: Partial<ConstructorParameters<typeof JwtVerifier>[0]> = {}) {
  return new JwtVerifier({
    algorithms: ["HS256"] as JwtAlgorithm[],
    secret: SECRET,
    clockToleranceSeconds: 30,
    requireExp: true,
    ...overrides,
  });
}

describe("JWT signature and algorithm", () => {
  it("accepts a valid HS256 token and returns its claims", () => {
    const result = verifier().verify(signJwt({ sub: "user-1", exp: now + 60 }, "HS256", SECRET));
    assert.ok(result.ok);
    assert.equal(result.ok && result.claims.sub, "user-1");
  });

  it("refuses a token whose payload was edited after signing", () => {
    const token = signJwt({ sub: "user-1", exp: now + 60 }, "HS256", SECRET);
    const [h, , s] = token.split(".");
    const forged = `${h}.${b64({ sub: "someone-else", exp: now + 60 })}.${s}`;
    assert.deepEqual(verifier().verify(forged), { ok: false, reason: "signature" });
  });

  it('never accepts "alg": "none", whatever the allow-list', () => {
    const token = signJwt({ sub: "x", exp: now + 60 }, "none", undefined);
    assert.deepEqual(verifier().verify(token), { ok: false, reason: "algorithm" });
  });

  it("refuses an algorithm that is not in the allow-list", () => {
    const token = signJwt({ sub: "x", exp: now + 60 }, "HS512", SECRET);
    assert.deepEqual(verifier().verify(token), { ok: false, reason: "algorithm" });
  });

  it("is not fooled by algorithm confusion (HS256 signed with the RSA public key as secret)", () => {
    // The classic attack: the server only has a public key, the attacker
    // signs HS256 with that public key's PEM as the HMAC secret. Allowing
    // both families must still never use a public key as an HMAC secret.
    const pem = Buffer.from(rsa.publicKey.export({ type: "spki", format: "pem" }) as string);
    const v = verifier({ algorithms: ["RS256", "HS256"], secret: undefined, publicKeys: [rsa.publicKey] });
    const token = signJwt({ sub: "attacker", exp: now + 60 }, "HS256", pem);
    assert.deepEqual(v.verify(token), { ok: false, reason: "signature" });
  });

  it("verifies RS256 and ES256, and tries every configured key (rotation)", () => {
    const v = verifier({
      algorithms: ["RS256", "ES256"],
      secret: undefined,
      publicKeys: [rsa2.publicKey, rsa.publicKey, ec.publicKey],
    });
    assert.ok(v.verify(signJwt({ sub: "r", exp: now + 60 }, "RS256", rsa.privateKey)).ok, "old key still accepted");
    assert.ok(v.verify(signJwt({ sub: "r", exp: now + 60 }, "RS256", rsa2.privateKey)).ok, "new key accepted");
    assert.ok(v.verify(signJwt({ sub: "e", exp: now + 60 }, "ES256", ec.privateKey)).ok);
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
    assert.deepEqual(v.verify(signJwt({ sub: "r", exp: now + 60 }, "RS256", other.privateKey)), {
      ok: false,
      reason: "signature",
    });
  });

  it("refuses malformed and oversized tokens before doing any crypto", () => {
    assert.deepEqual(verifier().verify("not-a-jwt"), { ok: false, reason: "malformed" });
    assert.deepEqual(verifier().verify("a.b"), { ok: false, reason: "malformed" });
    assert.deepEqual(verifier().verify(`${b64([1])}.${b64({})}.sig`), { ok: false, reason: "malformed" });
    assert.deepEqual(verifier().verify("a".repeat(9000)), { ok: false, reason: "too_large" });
  });
});

describe("JWT time, issuer and audience claims", () => {
  it("refuses expired tokens, allowing the configured clock tolerance", () => {
    const v = verifier();
    assert.deepEqual(v.verify(signJwt({ sub: "x", exp: now - 120 }, "HS256", SECRET)), { ok: false, reason: "expired" });
    assert.ok(v.verify(signJwt({ sub: "x", exp: now - 10 }, "HS256", SECRET)).ok, "10s late is inside the 30s tolerance");
  });

  it("refuses tokens that are not valid yet (nbf)", () => {
    const token = signJwt({ sub: "x", exp: now + 600, nbf: now + 300 }, "HS256", SECRET);
    assert.deepEqual(verifier().verify(token), { ok: false, reason: "not_yet_valid" });
  });

  it("requires exp unless told otherwise", () => {
    const token = signJwt({ sub: "x" }, "HS256", SECRET);
    assert.deepEqual(verifier().verify(token), { ok: false, reason: "missing_exp" });
    assert.ok(verifier({ requireExp: false }).verify(token).ok);
  });

  it("checks issuer and audience (string or array) when configured", () => {
    const v = verifier({ issuer: "https://idp.example", audience: "orders-api" });
    const good = { sub: "x", exp: now + 60, iss: "https://idp.example" };
    assert.ok(v.verify(signJwt({ ...good, aud: "orders-api" }, "HS256", SECRET)).ok);
    assert.ok(v.verify(signJwt({ ...good, aud: ["other", "orders-api"] }, "HS256", SECRET)).ok);
    assert.deepEqual(v.verify(signJwt({ ...good, aud: "other" }, "HS256", SECRET)), { ok: false, reason: "audience" });
    assert.deepEqual(v.verify(signJwt({ ...good, iss: "https://evil", aud: "orders-api" }, "HS256", SECRET)), {
      ok: false,
      reason: "issuer",
    });
  });
});

describe("verified-token cache", () => {
  it("re-checks expiry on a cached token, so caching never extends a token's life", () => {
    const v = verifier({ clockToleranceSeconds: 0 });
    const token = signJwt({ sub: "x", exp: now + 5 }, "HS256", SECRET);
    assert.ok(v.verify(token, now).ok, "first verify fills the cache");
    assert.ok(v.verify(token, now + 1).ok, "cache hit while valid");
    assert.deepEqual(v.verify(token, now + 10), { ok: false, reason: "expired" });
  });

  it("only caches tokens that verified: a forged token stays forged on every try", () => {
    const v = verifier();
    const forged = signJwt({ sub: "x", exp: now + 60 }, "HS256", Buffer.from("w".repeat(40)));
    for (let i = 0; i < 3; i++) assert.deepEqual(v.verify(forged), { ok: false, reason: "signature" });
  });

  it("stays bounded under a flood of distinct valid tokens", () => {
    const v = verifier();
    for (let i = 0; i < 5100; i++) v.verify(signJwt({ sub: `u${i}`, exp: now + 60 }, "HS256", SECRET));
    const size = (v as unknown as { cache: Map<string, unknown> }).cache.size;
    assert.equal(size, 5000);
  });
});

describe("claim and header helpers", () => {
  it("reads dotted claim paths and only accepts strings and numbers", () => {
    const claims = { sub: "u1", org: { id: 42, name: "" }, roles: ["a"], n: Number.NaN };
    assert.equal(claimValue(claims, "sub"), "u1");
    assert.equal(claimValue(claims, "org.id"), "42");
    assert.equal(claimValue(claims, "org.name"), undefined, "empty string is missing");
    assert.equal(claimValue(claims, "roles"), undefined, "arrays are not identities");
    assert.equal(claimValue(claims, "org"), undefined, "objects are not identities");
    assert.equal(claimValue(claims, "missing.path"), undefined);
  });

  it("extracts bearer tokens case-insensitively and nothing else", () => {
    assert.equal(bearerToken("Bearer abc.def.ghi"), "abc.def.ghi");
    assert.equal(bearerToken("bearer   abc.def.ghi"), "abc.def.ghi");
    assert.equal(bearerToken("Basic dXNlcjpwYXNz"), undefined);
    assert.equal(bearerToken(undefined), undefined);
  });
});
