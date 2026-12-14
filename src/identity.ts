import type { Request } from "express";
import { createHash } from "node:crypto";
import { bearerToken, claimValue, type JwtFailure } from "./jwt.js";
import type { RoutePolicy } from "./routePolicy.js";

// Decides WHO a request is counted against. Before this existed the answer
// was always "the X-API-Key header, or else the IP". That is wrong for two
// very common setups:
//  - APIs authenticated with JWTs (Auth0, Cognito, Keycloak, Clerk, a home
//    grown issuer), where there is no API key, and IP is a bad proxy for a
//    user: a whole office shares one NAT address, and one user on mobile has
//    many.
//  - Multi-tenant APIs where a proxy in front already resolved the tenant
//    and set a header, and the limit should be per tenant, not per caller.
// Users of Kong, APISIX and NGINX Ingress have asked for exactly this
// (rate limit by a JWT claim); see COMPANY.md, sources 11 to 14.

// Whatever the client sends becomes part of a Redis key, so its length can't
// be the client's choice. Unbounded, a caller can send a 16KB header (Node's
// limit) and mint a 16KB Redis key per request, each with a distinct value,
// turning a rate limiter into a memory amplifier pointed at the store it
// depends on. Measured before this cap: a 7,000 character header produced a
// 7,018 byte Redis key and was accepted.
//
// Oversized values are hashed rather than rejected: the point is to bound the
// key, not to guess which long strings are legitimate. A hash keeps the
// mapping stable, so an unusual-but-real value is still limited consistently
// instead of being handed a fresh bucket per request.
export const MAX_KEY_MATERIAL_LENGTH = 128;

export function boundKeyMaterial(value: string): string {
  if (value.length <= MAX_KEY_MATERIAL_LENGTH) return value;
  return `h:${createHash("sha256").update(value).digest("base64url")}`;
}

function ipKey(req: Request): string {
  return `ip:${boundKeyMaterial(req.ip ?? "unknown")}`;
}

export type Identity =
  | {
      ok: true;
      /** Client part of the Redis key, prefixed by its source: key:, ip:, hdr:, jwt:. */
      key: string;
      /** Where the identity came from, for logs and tests. */
      source: "apiKey" | "ip" | "header" | "jwt";
      /** Tier taken from a verified token's tier claim (JWT routes only). */
      jwtTier?: string;
      /** True when the token had a tier claim (even one that maps to "default"). */
      fromToken?: boolean;
    }
  | {
      ok: false;
      /** Body message and the reason label for metrics. */
      message: string;
      reason: JwtFailure | "missing";
      wwwAuthenticate: string;
    };

const JWT_MESSAGES: Record<JwtFailure, string> = {
  malformed: "Bearer token is not a well-formed JWT",
  too_large: "Bearer token is too large",
  algorithm: "Bearer token uses an algorithm this gateway does not accept",
  signature: "Bearer token signature is invalid",
  expired: "Bearer token has expired",
  not_yet_valid: "Bearer token is not valid yet",
  missing_exp: "Bearer token has no expiry (exp)",
  issuer: "Bearer token was issued by an issuer this gateway does not accept",
  audience: "Bearer token is not intended for this audience",
};

/**
 * Resolves the identity a request is counted against on this route.
 *
 * A token that is present but invalid is always a 401, even when the route
 * would otherwise fall back to IP: the caller is presenting a credential and
 * it is wrong (most often expired), and silently limiting them per IP would
 * hide that from both sides.
 */
export function identify(req: Request, policy: RoutePolicy, apiKey: string | undefined): Identity {
  const limitBy = policy.limitBy ?? { type: "auto" };
  const missing = (what: string, wwwAuthenticate: string): Identity =>
    policy.requireIdentity
      ? { ok: false, message: `This route requires ${what}`, reason: "missing", wwwAuthenticate }
      : { ok: true, key: ipKey(req), source: "ip" };

  switch (limitBy.type) {
    case "auto":
      return apiKey
        ? { ok: true, key: `key:${boundKeyMaterial(apiKey)}`, source: "apiKey" }
        : { ok: true, key: ipKey(req), source: "ip" };

    case "ip":
      return { ok: true, key: ipKey(req), source: "ip" };

    case "header": {
      const value = req.header(limitBy.header)?.trim();
      if (!value) return missing(`a ${limitBy.header} header`, `Header name="${limitBy.header}"`);
      return { ok: true, key: `hdr:${boundKeyMaterial(value)}`, source: "header" };
    }

    case "jwt": {
      const jwt = policy.jwt;
      const token = bearerToken(req.header("authorization"));
      if (!jwt || !token) return missing("an Authorization: Bearer token", "Bearer");
      const result = jwt.verifier.verify(token);
      if (!result.ok) {
        return {
          ok: false,
          message: JWT_MESSAGES[result.reason],
          reason: result.reason,
          // RFC 6750 section 3: invalid_token for expired, revoked, malformed or otherwise invalid.
          wwwAuthenticate: `Bearer error="invalid_token", error_description="${JWT_MESSAGES[result.reason]}"`,
        };
      }
      const subject = claimValue(result.claims, limitBy.claim);
      if (subject === undefined) {
        return missing(`a token with a "${limitBy.claim}" claim`, "Bearer");
      }
      const tierValue = jwt.tierClaim ? claimValue(result.claims, jwt.tierClaim) : undefined;
      return {
        ok: true,
        key: `jwt:${boundKeyMaterial(subject)}`,
        source: "jwt",
        jwtTier: tierValue,
        fromToken: true,
      };
    }
  }
}
