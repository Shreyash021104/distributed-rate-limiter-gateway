import { createHmac, createPublicKey, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import type { JwksSource } from "./jwks.js";

// Minimal, dependency-free JWT verification (RFC 7519 / RFC 7515 compact
// form) for the one thing the gateway needs a token for: deciding WHO a
// request belongs to, so it can be counted against that caller's budget.
//
// Why verify at all, when the gateway only rate limits? Because a claim that
// is not verified is a header the client writes. If the gateway keyed limits
// on an unverified `sub`, a caller could mint a new subject per request and
// get a fresh budget every time, which is the exact bypass a rate limiter
// exists to prevent. So a token is used for identity only after its
// signature, expiry and (if configured) issuer and audience check out.
//
// Why not a library? The node:crypto primitives cover HS*, RS* and ES*, the
// surface is ~100 lines, and every check below is one an auditor can read in
// one sitting. The two classic JWT mistakes are handled explicitly:
//  - "alg": "none" is never accepted (the allow-list has no such entry).
//  - Algorithm confusion: an HS256 token is only checked against an HMAC
//    secret and an RS/ES token only against a public key, so a public key can
//    never be used as an HMAC secret.

export type JwtAlgorithm = "HS256" | "HS384" | "HS512" | "RS256" | "RS384" | "RS512" | "ES256" | "ES384";
export const JWT_ALGORITHMS: readonly JwtAlgorithm[] = [
  "HS256", "HS384", "HS512", "RS256", "RS384", "RS512", "ES256", "ES384",
];

const HASH: Record<JwtAlgorithm, string> = {
  HS256: "sha256", HS384: "sha384", HS512: "sha512",
  RS256: "sha256", RS384: "sha384", RS512: "sha512",
  ES256: "sha256", ES384: "sha384",
};

/** A bigger token than this is refused before any decoding or crypto. */
export const MAX_TOKEN_LENGTH = 8192;

export interface JwtVerifierOptions {
  algorithms: JwtAlgorithm[];
  /** HMAC secret for HS* algorithms. */
  secret?: Buffer;
  /** Public keys for the RS and ES algorithms; several allow key rotation. */
  publicKeys?: KeyObject[];
  /** Keys fetched from the identity provider's JWKS URL (see jwks.ts). */
  jwks?: JwksSource;
  issuer?: string;
  audience?: string;
  /** Allowed clock difference for exp/nbf, in seconds. */
  clockToleranceSeconds: number;
  /** Refuse tokens without an "exp" claim. */
  requireExp: boolean;
}

/** Why a token was refused; also the `reason` label of gateway_jwt_rejections_total. */
export type JwtFailure =
  | "malformed"
  | "too_large"
  | "algorithm"
  | "signature"
  | "expired"
  | "not_yet_valid"
  | "missing_exp"
  | "issuer"
  | "audience"
  /**
   * The token may well be valid, but the identity provider's keys could not
   * be fetched (never loaded yet, and the fetch failed). Not the caller's
   * fault, so it becomes a 503, not a 401.
   */
  | "keys_unavailable";

export type JwtResult =
  | { ok: true; claims: Record<string, unknown> }
  | { ok: false; reason: JwtFailure };

function decodeJson(segment: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf-8"));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

const SEGMENT = /^[A-Za-z0-9_-]+$/;

export function loadPublicKey(pem: string): KeyObject {
  return createPublicKey(pem);
}

/**
 * How many verified tokens to remember. A client sends the same token on
 * every request until it expires, and an ES256 verify costs about 86
 * microseconds of CPU (RS256 about 28, HS256 about 4; measured, see
 * COMPANY.md), so re-verifying the same bytes on every request is wasted
 * work. Only tokens that passed every check are cached, the time claims are
 * re-checked on every hit, and the cache belongs to one verifier, so a config
 * reload (new key, new issuer) starts from empty. At up to 8 KB per token the
 * worst case is about 40 MB; typical tokens are under 1 KB.
 */
export const VERIFIED_CACHE_SIZE = 5000;

export class JwtVerifier {
  private readonly cache = new Map<string, Record<string, unknown>>();

  constructor(private readonly options: JwtVerifierOptions) {}

  verify(token: string, nowSeconds = Date.now() / 1000): JwtResult {
    if (token.length > MAX_TOKEN_LENGTH) return { ok: false, reason: "too_large" };
    const cached = this.cache.get(token);
    if (cached) {
      const timeProblem = this.checkTime(cached, nowSeconds);
      if (timeProblem) {
        this.cache.delete(token);
        return { ok: false, reason: timeProblem };
      }
      return { ok: true, claims: cached };
    }
    const parts = token.split(".");
    // The signature segment may be empty (an unsigned "alg": "none" token);
    // such a token is then refused by the algorithm check, with that reason.
    if (parts.length !== 3 || !SEGMENT.test(parts[0]) || !SEGMENT.test(parts[1]) || !/^[A-Za-z0-9_-]*$/.test(parts[2])) {
      return { ok: false, reason: "malformed" };
    }
    const [h, p, s] = parts;
    const header = decodeJson(h);
    const claims = decodeJson(p);
    if (!header || !claims) return { ok: false, reason: "malformed" };

    const alg = header.alg;
    if (typeof alg !== "string" || !this.options.algorithms.includes(alg as JwtAlgorithm)) {
      return { ok: false, reason: "algorithm" };
    }
    const kid = typeof header.kid === "string" && header.kid.length > 0 ? header.kid : undefined;
    if (!this.signatureValid(alg as JwtAlgorithm, `${h}.${p}`, Buffer.from(s, "base64url"), kid)) {
      return { ok: false, reason: "signature" };
    }

    // Time claims are checked only after the signature: an unsigned "exp"
    // is just a number the client chose.
    const timeProblem = this.checkTime(claims, nowSeconds);
    if (timeProblem) return { ok: false, reason: timeProblem };
    if (this.options.issuer !== undefined && claims.iss !== this.options.issuer) {
      return { ok: false, reason: "issuer" };
    }
    if (this.options.audience !== undefined) {
      const aud = claims.aud;
      const matches = Array.isArray(aud) ? aud.includes(this.options.audience) : aud === this.options.audience;
      if (!matches) return { ok: false, reason: "audience" };
    }
    if (this.cache.size >= VERIFIED_CACHE_SIZE) {
      // Map iterates in insertion order, so this evicts the oldest entry.
      this.cache.delete(this.cache.keys().next().value as string);
    }
    this.cache.set(token, claims);
    return { ok: true, claims };
  }

  /**
   * verify(), plus one chance to fetch the identity provider's keys when the
   * signature failed because the key it names is not cached yet: the normal
   * case right after the IdP rotates, and on the very first request after
   * boot. The refetch is throttled inside JwksSource, so a stream of tokens
   * with made-up kids costs at most one fetch per interval.
   */
  async verifyAsync(token: string, nowSeconds?: number): Promise<JwtResult> {
    const first = this.verify(token, nowSeconds);
    const jwks = this.options.jwks;
    if (first.ok || first.reason !== "signature" || !jwks) return first;
    const kid = headerKid(token);
    const unknownKey = !jwks.loaded || (kid !== undefined && !jwks.hasKid(kid));
    if (!unknownKey) return first;
    await jwks.refreshForUnknownKid();
    if (!jwks.loaded) return { ok: false, reason: "keys_unavailable" };
    return this.verify(token, nowSeconds);
  }

  private checkTime(claims: Record<string, unknown>, nowSeconds: number): JwtFailure | undefined {
    const tol = this.options.clockToleranceSeconds;
    if (claims.exp === undefined) {
      if (this.options.requireExp) return "missing_exp";
    } else if (typeof claims.exp !== "number" || nowSeconds > claims.exp + tol) {
      return "expired";
    }
    if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || nowSeconds + tol < claims.nbf)) {
      return "not_yet_valid";
    }
    return undefined;
  }

  private signatureValid(alg: JwtAlgorithm, signingInput: string, signature: Buffer, kid?: string): boolean {
    const hash = HASH[alg];
    if (alg.startsWith("HS")) {
      const secret = this.options.secret;
      if (!secret) return false;
      const expected = createHmac(hash, secret).update(signingInput).digest();
      return expected.length === signature.length && timingSafeEqual(expected, signature);
    }
    const data = Buffer.from(signingInput);
    const candidates = [...(this.options.publicKeys ?? []), ...(this.options.jwks?.keysFor(kid, alg) ?? [])];
    for (const key of candidates) {
      const type = key.asymmetricKeyType;
      // Key type must match the algorithm family, or verification is not attempted.
      if (alg.startsWith("RS") && type !== "rsa") continue;
      if (alg.startsWith("ES") && type !== "ec") continue;
      try {
        const ok = alg.startsWith("ES")
          ? verify(hash, data, { key, dsaEncoding: "ieee-p1363" }, signature)
          : verify(hash, data, key, signature);
        if (ok) return true;
      } catch {
        // A wrong-curve key throws; treat as "this key did not match".
      }
    }
    return false;
  }
}

function headerKid(token: string): string | undefined {
  const segment = token.split(".")[0];
  try {
    const header: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf-8"));
    const kid = (header as { kid?: unknown } | null)?.kid;
    return typeof kid === "string" && kid.length > 0 ? kid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads a dotted claim path ("sub", "org.id") from verified claims. Only
 * strings and finite numbers become identities; objects, arrays and empty
 * strings count as missing.
 */
export function claimValue(claims: Record<string, unknown>, path: string): string | undefined {
  let value: unknown = claims;
  for (const part of path.split(".")) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

/** Extracts the token from "Authorization: Bearer <token>". */
export function bearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer[ \t]+(\S+)\s*$/i.exec(header);
  return match ? match[1] : undefined;
}
