import { createHash, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import type { Algorithm } from "./limiters/types.js";
import { JWT_ALGORITHMS, JwtVerifier, loadPublicKey, type JwtAlgorithm } from "./jwt.js";
import { JwksSource, jwksUrlProblem } from "./jwks.js";

// Route policy: which paths the gateway serves, where each one is proxied,
// and how each one is limited. Before this file existed every request got the
// same global limit and the same fail-open behaviour, mounted on three
// hard-coded demo prefixes. That is fine for proving the algorithms correct
// and useless for putting the gateway in front of a real API, where a search
// endpoint, a login endpoint and a health check need different budgets, paid
// customers need a bigger budget than free ones, and an auth endpoint would
// rather reject than run unmetered while Redis is down.
//
// The format is plain JSON so it needs no extra dependency, and it is
// validated as a whole at boot. Like env.ts, every problem is collected and
// reported together: a typo in a limit must stop the process with a message
// saying which route and which field, not silently become NaN under load.

export type FailMode = "open" | "closed";

/**
 * "enforce" rejects over-limit requests with 429. "shadow" runs the exact same
 * limiter against the exact same Redis counters but always lets the request
 * through, counting what it would have rejected (outcome="shadow_rejected").
 * It exists so a limit can be tried on live traffic before it can hurt a real
 * customer: the same idea as shadowMode in Envoy Gateway and dryRun in NGINX
 * Gateway Fabric.
 */
export type RouteMode = "enforce" | "shadow";

/**
 * Who a request is counted against.
 * - "auto": the X-API-Key header if sent, otherwise the client IP (the
 *   gateway's original behaviour, and the default).
 * - "ip": always the client IP, even when a key is sent.
 * - header: the value of a named header (a tenant or user id set by a
 *   trusted proxy in front of the gateway).
 * - jwt: a claim of a signature-verified bearer token ("sub", "org_id",
 *   "tenant.id"). Unverified claims are never used: a client could mint a
 *   new subject per request and get a fresh budget each time.
 */
export type LimitBy =
  | { type: "auto" }
  | { type: "ip" }
  | { type: "header"; header: string }
  | { type: "jwt"; claim: string };

/** Non-secret description of the JWT settings, for logs, diffs and the config version. */
export interface JwtSummary {
  algorithms: JwtAlgorithm[];
  issuer?: string;
  audience?: string;
  clockToleranceSeconds: number;
  requireExp: boolean;
  tierClaim?: string;
  tiers: string[];
  /** Env var holding the HMAC secret (its name, never its value). */
  secretEnv?: string;
  /** Short SHA-256 fingerprints of the public keys (SPKI DER). */
  publicKeyFingerprints: string[];
  /** Where keys are fetched from: a JWKS URL, or "discovery:<issuer>". */
  jwks?: string;
  jwksCacheSeconds?: number;
}

export interface JwtSettings {
  verifier: JwtVerifier;
  summary: JwtSummary;
  /** Present when keys are fetched from the identity provider. */
  jwks?: JwksSource;
}

export interface TierPolicy {
  limit: number;
  windowSeconds: number;
}

export interface RouteConfig {
  /** Stable id, used in Redis keys and the `route` metric label. */
  id: string;
  /** Path prefix, matched on segment boundaries ("/api" matches "/api/x", not "/apix"). */
  path: string;
  upstream: string;
  algorithm: Algorithm;
  limit: number;
  windowSeconds: number;
  /** What to do when the limiter cannot reach Redis. */
  failMode: FailMode;
  /** Enforce the limit (429) or only measure it (shadow). */
  mode: RouteMode;
  /** Reject requests with no API key, or with one not listed in apiKeys, with 401. */
  requireApiKey: boolean;
  /** Remove the matched prefix before proxying (true) or forward the full path (false). */
  stripPrefix: boolean;
  /** Per-tier overrides of limit/windowSeconds. Keys not in any tier use the route's own limit. */
  tiers: Record<string, TierPolicy>;
  /** Which identity each request is counted against. */
  limitBy: LimitBy;
  /**
   * When the identity limitBy asks for is missing (no header, no token),
   * reject with 401 (true) or fall back to the client IP (false).
   */
  requireIdentity: boolean;
}

export interface ApiKeyEntry {
  /** Human label for logs; never the key itself. */
  name: string;
  /** Hex SHA-256 of the API key. The plaintext key is never stored in config. */
  sha256: string;
  tier: string;
}

export interface GatewayConfig {
  routes: RouteConfig[];
  apiKeys: ApiKeyEntry[];
  /**
   * Tiers that API keys issued from the admin console may be given, beyond
   * the tiers of the file's own apiKeys. Lets a config with no keys in it
   * still define "free" and "pro" limits for keys issued at runtime.
   */
  apiKeyTiers: string[];
  /** Present when the file has a "jwt" section. */
  jwt?: JwtSettings;
  /** Where the config came from, for the startup log. */
  source: string;
  /**
   * Problems that are legal but probably a mistake (today: sliding-window
   * limits whose per-client Redis memory is large). Logged at boot and on
   * every reload; never fatal.
   */
  warnings: string[];
}

export class ConfigError extends Error {}

const ALGORITHMS: readonly Algorithm[] = ["token-bucket", "sliding-window", "fixed-window"];
const FAIL_MODES: readonly FailMode[] = ["open", "closed"];
const MODES: readonly RouteMode[] = ["enforce", "shadow"];

// A sliding-window log stores one sorted-set entry per request in the window,
// so a client's memory grows with the limit. Measured with MEMORY USAGE on
// Redis 7.0.15 (2026-12-09, see COMPANY.md): 408 B at limit 5, 7,256 B at
// limit 100, 145,024 B at limit 1000, i.e. about 145 bytes per allowed
// request. A token bucket is a flat 152 B whatever the limit. Above this
// limit the difference is worth telling the operator about.
export const SLIDING_WINDOW_WARN_LIMIT = 1000;
const SLIDING_WINDOW_BYTES_PER_ENTRY = 145;
// The gateway's own endpoints are mounted before any route, so a route under
// them would never receive traffic. Better to say so at boot than to leave a
// user wondering why /metrics/foo never reaches their backend.
const RESERVED_PATHS = ["/health", "/ready", "/metrics", "/_admin"];
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PATH_PATTERN = /^\/[A-Za-z0-9._~\-/]*$/;
const TIER_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
// RFC 7230 token characters, which is what a header name may contain.
const HEADER_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const CLAIM_PATTERN = /^[A-Za-z0-9_:-]{1,64}(\.[A-Za-z0-9_:-]{1,64}){0,3}$/;
// Headers the gateway or the HTTP stack already gives meaning to. Keying on
// them is either pointless (Host) or a mistake (Authorization: use jwtClaim,
// which verifies it; X-API-Key: use "auto", which also resolves its tier).
const RESERVED_LIMIT_HEADERS = ["authorization", "x-api-key", "host", "cookie", "content-length"];
// RFC 7518 section 3.2: an HMAC key must be at least as long as the hash output.
const MIN_HMAC_SECRET_BYTES = 32;

export interface ConfigDefaults {
  upstream: string;
  limit: number;
  windowSeconds: number;
}

/**
 * The routes the gateway has always served, used when no config file is
 * given: all three algorithms side by side on /api/tb, /api/sw and /api/fw,
 * sharing one limit. Keeps the 30-second demo and every proof script working
 * exactly as before.
 */
export function demoConfig(defaults: ConfigDefaults): GatewayConfig {
  const route = (id: string, algorithm: Algorithm): RouteConfig => ({
    id,
    path: `/api/${id}`,
    upstream: defaults.upstream,
    algorithm,
    limit: defaults.limit,
    windowSeconds: defaults.windowSeconds,
    failMode: "open",
    mode: "enforce",
    requireApiKey: false,
    stripPrefix: true,
    tiers: {},
    limitBy: { type: "auto" },
    requireIdentity: false,
  });
  return {
    routes: [route("tb", "token-bucket"), route("sw", "sliding-window"), route("fw", "fixed-window")],
    apiKeys: [],
    apiKeyTiers: [],
    source: "built-in demo routes (set GATEWAY_CONFIG to use your own)",
    warnings: [],
  };
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface ParseOptions {
  /** Where secrets named by the file (jwt.secretEnv) are read from. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Directory that relative paths in the file (jwt.publicKeyFiles) resolve against. */
  baseDir?: string;
  /** HTTP client for JWKS and discovery fetches (tests inject one). Defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

/** Validate an already-parsed config object. Throws ConfigError listing every problem. */
export function parseConfig(
  raw: unknown,
  defaults: ConfigDefaults,
  source = "inline",
  parseOptions: ParseOptions = {}
): GatewayConfig {
  const problems: string[] = [];

  if (!isObject(raw)) {
    throw new ConfigError(`${source}: config must be a JSON object with a "routes" array`);
  }
  for (const key of Object.keys(raw)) {
    if (!["defaults", "routes", "apiKeys", "apiKeyTiers", "jwt", "$schema", "_comment"].includes(key)) {
      problems.push(`unknown top-level field "${key}"`);
    }
  }

  const fileDefaults = raw.defaults === undefined ? {} : raw.defaults;
  if (!isObject(fileDefaults)) problems.push(`"defaults" must be an object`);
  const d: Json = isObject(fileDefaults) ? fileDefaults : {};

  const positiveInt = (where: string, value: unknown): number | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
      problems.push(`${where} must be a positive integer, got ${JSON.stringify(value)}`);
      return undefined;
    }
    return value;
  };
  const oneOf = <T extends string>(where: string, value: unknown, allowed: readonly T[]): T | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || !allowed.includes(value as T)) {
      problems.push(`${where} must be one of ${allowed.join(", ")}, got ${JSON.stringify(value)}`);
      return undefined;
    }
    return value as T;
  };
  const bool = (where: string, value: unknown): boolean | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "boolean") {
      problems.push(`${where} must be true or false, got ${JSON.stringify(value)}`);
      return undefined;
    }
    return value;
  };
  const upstreamUrl = (where: string, value: unknown): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "string") {
      problems.push(`${where} must be a URL string`);
      return undefined;
    }
    try {
      const u = new URL(value);
      if (u.protocol !== "http:" && u.protocol !== "https:") {
        problems.push(`${where}="${value}" must use http or https`);
      }
    } catch {
      problems.push(`${where}="${value}" is not a valid URL`);
    }
    return value;
  };

  const defUpstream = upstreamUrl("defaults.upstream", d.upstream) ?? defaults.upstream;
  const defAlgorithm = oneOf("defaults.algorithm", d.algorithm, ALGORITHMS) ?? "sliding-window";
  const defLimit = positiveInt("defaults.limit", d.limit) ?? defaults.limit;
  const defWindow = positiveInt("defaults.windowSeconds", d.windowSeconds) ?? defaults.windowSeconds;
  const defFailMode = oneOf("defaults.failMode", d.failMode, FAIL_MODES) ?? "open";
  const defMode = oneOf("defaults.mode", d.mode, MODES) ?? "enforce";
  const defRequire = bool("defaults.requireApiKey", d.requireApiKey) ?? false;
  const defStrip = bool("defaults.stripPrefix", d.stripPrefix) ?? true;

  // API keys first, so routes can be checked against the tiers that exist.
  const apiKeys: ApiKeyEntry[] = [];
  const knownTiers = new Set<string>();
  if (raw.apiKeys !== undefined && !Array.isArray(raw.apiKeys)) {
    problems.push(`"apiKeys" must be an array`);
  }
  const seenHashes = new Set<string>();
  (Array.isArray(raw.apiKeys) ? raw.apiKeys : []).forEach((entry, i) => {
    const where = `apiKeys[${i}]`;
    if (!isObject(entry)) {
      problems.push(`${where} must be an object`);
      return;
    }
    if ("key" in entry || "apiKey" in entry) {
      problems.push(
        `${where} contains a plaintext key. Store only its SHA-256 ("sha256"); ` +
          `generate it with: npm run hash-key -- <your-key>`
      );
    }
    const name = typeof entry.name === "string" && entry.name.length > 0 ? entry.name : `key-${i}`;
    const sha = typeof entry.sha256 === "string" ? entry.sha256.toLowerCase() : "";
    if (!SHA256_PATTERN.test(sha)) {
      problems.push(`${where}.sha256 must be a 64-character hex SHA-256 digest`);
    } else if (seenHashes.has(sha)) {
      problems.push(`${where} duplicates an earlier key's sha256`);
    }
    seenHashes.add(sha);
    const tier = entry.tier;
    if (typeof tier !== "string" || !TIER_PATTERN.test(tier)) {
      problems.push(`${where}.tier must be a lowercase name like "pro", got ${JSON.stringify(tier)}`);
    } else if (tier === "default") {
      problems.push(`${where}.tier "default" is reserved for keys with no tier`);
    } else {
      knownTiers.add(tier);
    }
    apiKeys.push({ name, sha256: sha, tier: typeof tier === "string" ? tier : "" });
  });

  // Tiers for keys issued from the admin console (src/keyStore.ts).
  const apiKeyTiers: string[] = [];
  if (raw.apiKeyTiers !== undefined) {
    if (!Array.isArray(raw.apiKeyTiers)) {
      problems.push(`"apiKeyTiers" must be an array of tier names like ["free", "pro"]`);
    } else {
      for (const tier of raw.apiKeyTiers) {
        if (typeof tier !== "string" || !TIER_PATTERN.test(tier) || tier === "default") {
          problems.push(`apiKeyTiers contains ${JSON.stringify(tier)}; tier names are lowercase like "pro" and "default" is reserved`);
        } else if (!apiKeyTiers.includes(tier)) {
          apiKeyTiers.push(tier);
          knownTiers.add(tier);
        }
      }
    }
  }

  const jwt = parseJwt(raw.jwt, problems, knownTiers, parseOptions);

  if (!Array.isArray(raw.routes) || raw.routes.length === 0) {
    problems.push(`"routes" must be a non-empty array`);
  }
  const routes: RouteConfig[] = [];
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  (Array.isArray(raw.routes) ? raw.routes : []).forEach((entry, i) => {
    const where = `routes[${i}]`;
    if (!isObject(entry)) {
      problems.push(`${where} must be an object`);
      return;
    }
    const allowedFields = [
      "id", "path", "upstream", "algorithm", "limit", "windowSeconds",
      "failMode", "mode", "requireApiKey", "stripPrefix", "tiers", "limitBy", "requireIdentity", "_comment",
    ];
    for (const key of Object.keys(entry)) {
      if (!allowedFields.includes(key)) problems.push(`${where} has unknown field "${key}"`);
    }

    let path = typeof entry.path === "string" ? entry.path : "";
    if (!PATH_PATTERN.test(path)) {
      problems.push(
        `${where}.path must be a literal prefix starting with "/" (no wildcards or parameters), got ${JSON.stringify(entry.path)}`
      );
    }
    if (path.length > 1 && path.endsWith("/")) path = path.replace(/\/+$/, "");
    if (RESERVED_PATHS.some((r) => path === r || path.startsWith(`${r}/`))) {
      problems.push(`${where}.path "${path}" is reserved for the gateway's own ${path.split("/")[1]} endpoint`);
    }
    if (seenPaths.has(path)) problems.push(`${where}.path "${path}" is already used by another route`);
    seenPaths.add(path);

    const derivedId = path === "/" ? "root" : path.slice(1).replace(/[^a-z0-9_-]+/gi, "-").toLowerCase();
    const id = typeof entry.id === "string" ? entry.id : derivedId;
    if (!ID_PATTERN.test(id)) {
      problems.push(`${where}.id must be lowercase letters, digits, "-" or "_" (max 64), got ${JSON.stringify(id)}`);
    }
    if (seenIds.has(id)) problems.push(`${where}.id "${id}" is already used by another route`);
    seenIds.add(id);

    const limit = positiveInt(`${where}.limit`, entry.limit) ?? defLimit;
    const windowSeconds = positiveInt(`${where}.windowSeconds`, entry.windowSeconds) ?? defWindow;

    const tiers: Record<string, TierPolicy> = {};
    if (entry.tiers !== undefined && !isObject(entry.tiers)) {
      problems.push(`${where}.tiers must be an object like {"pro": {"limit": 100}}`);
    }
    for (const [tierName, tierValue] of Object.entries(isObject(entry.tiers) ? entry.tiers : {})) {
      const tw = `${where}.tiers.${tierName}`;
      if (!knownTiers.has(tierName)) {
        // A tier no key belongs to is almost always a typo ("Pro" vs "pro"),
        // and its only effect would be paying customers silently getting the
        // free limit.
        problems.push(`${tw} is not the tier of any entry in apiKeys, listed in apiKeyTiers, or listed in jwt.tiers`);
      }
      if (!isObject(tierValue)) {
        problems.push(`${tw} must be an object with "limit" and optionally "windowSeconds"`);
        continue;
      }
      const tierLimit = positiveInt(`${tw}.limit`, tierValue.limit);
      if (tierLimit === undefined && tierValue.limit === undefined) problems.push(`${tw}.limit is required`);
      tiers[tierName] = {
        limit: tierLimit ?? limit,
        windowSeconds: positiveInt(`${tw}.windowSeconds`, tierValue.windowSeconds) ?? windowSeconds,
      };
    }

    routes.push({
      id,
      path,
      upstream: upstreamUrl(`${where}.upstream`, entry.upstream) ?? defUpstream,
      algorithm: oneOf(`${where}.algorithm`, entry.algorithm, ALGORITHMS) ?? defAlgorithm,
      limit,
      windowSeconds,
      failMode: oneOf(`${where}.failMode`, entry.failMode, FAIL_MODES) ?? defFailMode,
      mode: oneOf(`${where}.mode`, entry.mode, MODES) ?? defMode,
      requireApiKey: bool(`${where}.requireApiKey`, entry.requireApiKey) ?? defRequire,
      stripPrefix: bool(`${where}.stripPrefix`, entry.stripPrefix) ?? defStrip,
      tiers,
      limitBy: parseLimitBy(`${where}.limitBy`, entry.limitBy, problems, raw.jwt !== undefined),
      requireIdentity: bool(`${where}.requireIdentity`, entry.requireIdentity) ?? false,
    });
  });

  if (problems.length > 0) {
    throw new ConfigError(
      `Invalid gateway config (${source}):\n` + problems.map((p) => `  - ${p}`).join("\n")
    );
  }
  const warnings = memoryWarnings(routes);
  for (const route of routes) {
    if (route.limitBy.type === "header") {
      // A header is whatever the client says it is. That is fine when a
      // proxy in front of the gateway sets it, and a bypass when it does not:
      // a caller rotating the value gets a fresh budget per request.
      warnings.push(
        `route "${route.id}": limitBy header "${route.limitBy.header}" is only as trustworthy as whoever sets it. ` +
          `Make sure a proxy in front of the gateway overwrites it; otherwise a client can change it to get a new budget.`
      );
    }
    if (route.requireIdentity && route.limitBy.type !== "header" && route.limitBy.type !== "jwt") {
      warnings.push(`route "${route.id}": requireIdentity has no effect with limitBy "${route.limitBy.type}"`);
    }
  }
  for (const route of routes) {
    if (route.mode === "shadow" && route.failMode === "closed") {
      warnings.push(
        `route "${route.id}": failMode "closed" has no effect while mode is "shadow" ` +
          `(a shadow route never rejects, including during a Redis outage)`
      );
    }
  }
  return { routes, apiKeys, apiKeyTiers, ...(jwt ? { jwt } : {}), source, warnings };
}

function parseLimitBy(where: string, value: unknown, problems: string[], hasJwt: boolean): LimitBy {
  if (value === undefined || value === "auto") return { type: "auto" };
  if (value === "ip") return { type: "ip" };
  if (isObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && typeof value.header === "string") {
      const header = value.header;
      if (!HEADER_PATTERN.test(header)) {
        problems.push(`${where}.header must be a header name like "X-Tenant-Id", got ${JSON.stringify(header)}`);
      } else if (RESERVED_LIMIT_HEADERS.includes(header.toLowerCase())) {
        problems.push(
          `${where}.header "${header}" cannot be used: use limitBy "auto" for X-API-Key, ` +
            `{"jwtClaim": "sub"} for Authorization (it verifies the token), or "ip"`
        );
      }
      return { type: "header", header: header.toLowerCase() };
    }
    if (keys.length === 1 && typeof value.jwtClaim === "string") {
      const claim = value.jwtClaim;
      if (!CLAIM_PATTERN.test(claim)) {
        problems.push(`${where}.jwtClaim must be a claim name or dotted path like "sub" or "org.id", got ${JSON.stringify(claim)}`);
      }
      if (!hasJwt) {
        problems.push(`${where} limits by a JWT claim, but the config has no top-level "jwt" section to verify tokens with`);
      }
      return { type: "jwt", claim };
    }
  }
  problems.push(
    `${where} must be "auto", "ip", {"header": "<name>"} or {"jwtClaim": "<claim>"}, got ${JSON.stringify(value)}`
  );
  return { type: "auto" };
}

/**
 * Validates the top-level "jwt" section and builds the verifier. Secrets
 * never live in the file: the HMAC secret comes from the env var it names,
 * and public keys from PEM files, re-read on every reload so a key rotation
 * is a file swap plus SIGHUP.
 */
function parseJwt(
  value: unknown,
  problems: string[],
  knownTiers: Set<string>,
  options: ParseOptions
): JwtSettings | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) {
    problems.push(`"jwt" must be an object`);
    return undefined;
  }
  const allowed = [
    "algorithms", "secretEnv", "publicKeyFiles", "jwksUrl", "oidcDiscovery", "jwksCacheSeconds",
    "issuer", "audience", "clockToleranceSeconds", "requireExp", "tierClaim", "tiers", "_comment",
  ];
  for (const key of Object.keys(value)) {
    if (key === "secret") {
      problems.push(`jwt.secret is not allowed: put the secret in an environment variable and name it in jwt.secretEnv`);
    } else if (!allowed.includes(key)) {
      problems.push(`jwt has unknown field "${key}"`);
    }
  }
  const before = problems.length;

  const algorithms: JwtAlgorithm[] = [];
  if (!Array.isArray(value.algorithms) || value.algorithms.length === 0) {
    problems.push(`jwt.algorithms must be a non-empty array such as ["RS256"] (one of ${JWT_ALGORITHMS.join(", ")})`);
  } else {
    for (const alg of value.algorithms) {
      if (typeof alg !== "string" || !JWT_ALGORITHMS.includes(alg as JwtAlgorithm)) {
        problems.push(`jwt.algorithms contains ${JSON.stringify(alg)}; allowed: ${JWT_ALGORITHMS.join(", ")} ("none" is never allowed)`);
      } else {
        algorithms.push(alg as JwtAlgorithm);
      }
    }
  }
  const usesHmac = algorithms.some((a) => a.startsWith("HS"));
  const usesKeys = algorithms.some((a) => !a.startsWith("HS"));

  let secret: Buffer | undefined;
  let secretEnv: string | undefined;
  if (value.secretEnv !== undefined) {
    if (typeof value.secretEnv !== "string" || !/^[A-Z_][A-Z0-9_]*$/.test(value.secretEnv)) {
      problems.push(`jwt.secretEnv must be an environment variable name like "GATEWAY_JWT_SECRET"`);
    } else {
      secretEnv = value.secretEnv;
      const raw = (options.env ?? process.env)[secretEnv];
      if (!raw) {
        problems.push(`jwt.secretEnv names ${secretEnv}, which is not set`);
      } else if (Buffer.byteLength(raw, "utf-8") < MIN_HMAC_SECRET_BYTES) {
        problems.push(`${secretEnv} must be at least ${MIN_HMAC_SECRET_BYTES} bytes for HMAC (RFC 7518 section 3.2)`);
      } else {
        secret = Buffer.from(raw, "utf-8");
      }
    }
  }
  if (usesHmac && value.secretEnv === undefined) {
    problems.push(`jwt.algorithms includes an HS algorithm, so jwt.secretEnv is required`);
  }
  if (!usesHmac && value.secretEnv !== undefined) {
    problems.push(`jwt.secretEnv is set but jwt.algorithms has no HS algorithm`);
  }

  const publicKeys: KeyObject[] = [];
  const fingerprints: string[] = [];
  if (value.publicKeyFiles !== undefined) {
    if (!Array.isArray(value.publicKeyFiles) || value.publicKeyFiles.length === 0) {
      problems.push(`jwt.publicKeyFiles must be a non-empty array of PEM file paths`);
    } else {
      value.publicKeyFiles.forEach((file, i) => {
        if (typeof file !== "string" || file.length === 0) {
          problems.push(`jwt.publicKeyFiles[${i}] must be a file path`);
          return;
        }
        const full = resolvePath(options.baseDir ?? process.cwd(), file);
        try {
          const key = loadPublicKey(readFileSync(full, "utf-8"));
          const type = key.asymmetricKeyType;
          if (type !== "rsa" && type !== "ec") {
            problems.push(`jwt.publicKeyFiles[${i}] ("${file}") is a ${type} key; only RSA and EC keys are supported`);
            return;
          }
          if (!algorithms.some((a) => (type === "rsa" ? a.startsWith("RS") : a.startsWith("ES")))) {
            problems.push(`jwt.publicKeyFiles[${i}] ("${file}") is an ${type.toUpperCase()} key but jwt.algorithms allows no ${type === "rsa" ? "RS" : "ES"} algorithm`);
            return;
          }
          publicKeys.push(key);
          const der = key.export({ type: "spki", format: "der" });
          fingerprints.push(createHash("sha256").update(der).digest("hex").slice(0, 16));
        } catch (err) {
          problems.push(`jwt.publicKeyFiles[${i}] ("${file}") could not be read as a PEM public key: ${(err as Error).message}`);
        }
      });
    }
  }
  const optionalString = (field: "issuer" | "audience" | "tierClaim" | "jwksUrl"): string | undefined => {
    const v = value[field];
    if (v === undefined) return undefined;
    if (typeof v !== "string" || v.length === 0) {
      problems.push(`jwt.${field} must be a non-empty string`);
      return undefined;
    }
    return v;
  };
  const issuer = optionalString("issuer");
  const audience = optionalString("audience");
  const tierClaim = optionalString("tierClaim");

  // Keys from the identity provider: a JWKS URL, or the issuer's OpenID
  // Connect discovery document, which names the JWKS URL.
  const jwksUrl = optionalString("jwksUrl");
  if (jwksUrl !== undefined) {
    const problem = jwksUrlProblem(jwksUrl);
    if (problem) problems.push(`jwt.jwksUrl ${problem}, got ${JSON.stringify(jwksUrl)}`);
  }
  let oidcDiscovery = false;
  if (value.oidcDiscovery !== undefined) {
    if (typeof value.oidcDiscovery !== "boolean") problems.push(`jwt.oidcDiscovery must be true or false`);
    else oidcDiscovery = value.oidcDiscovery;
  }
  if (oidcDiscovery) {
    if (issuer === undefined) {
      problems.push(`jwt.oidcDiscovery needs jwt.issuer: the keys are found at <issuer>/.well-known/openid-configuration`);
    } else {
      const problem = jwksUrlProblem(issuer);
      if (problem) problems.push(`jwt.issuer ${problem} when jwt.oidcDiscovery is true, got ${JSON.stringify(issuer)}`);
    }
    if (jwksUrl !== undefined) problems.push(`set either jwt.jwksUrl or jwt.oidcDiscovery, not both`);
  }
  const fetchesKeys = jwksUrl !== undefined || oidcDiscovery;
  if (fetchesKeys && !usesKeys) {
    problems.push(`jwt.${jwksUrl !== undefined ? "jwksUrl" : "oidcDiscovery"} is set but jwt.algorithms has no RS or ES algorithm`);
  }
  let jwksCacheSeconds = 600;
  if (value.jwksCacheSeconds !== undefined) {
    const c = value.jwksCacheSeconds;
    if (typeof c !== "number" || !Number.isInteger(c) || c < 30 || c > 86400) {
      problems.push(`jwt.jwksCacheSeconds must be an integer from 30 to 86400, got ${JSON.stringify(c)}`);
    } else {
      jwksCacheSeconds = c;
    }
    if (!fetchesKeys) problems.push(`jwt.jwksCacheSeconds is set but neither jwt.jwksUrl nor jwt.oidcDiscovery is`);
  }
  if (usesKeys && value.publicKeyFiles === undefined && !fetchesKeys) {
    problems.push(
      `jwt.algorithms includes an RS or ES algorithm, so one of jwt.jwksUrl, jwt.oidcDiscovery or jwt.publicKeyFiles is required`
    );
  }
  if (tierClaim !== undefined && !CLAIM_PATTERN.test(tierClaim)) {
    problems.push(`jwt.tierClaim must be a claim name or dotted path like "plan", got ${JSON.stringify(tierClaim)}`);
  }

  let clockToleranceSeconds = 30;
  if (value.clockToleranceSeconds !== undefined) {
    const t = value.clockToleranceSeconds;
    if (typeof t !== "number" || !Number.isInteger(t) || t < 0 || t > 300) {
      problems.push(`jwt.clockToleranceSeconds must be an integer from 0 to 300, got ${JSON.stringify(t)}`);
    } else {
      clockToleranceSeconds = t;
    }
  }
  let requireExp = true;
  if (value.requireExp !== undefined) {
    if (typeof value.requireExp !== "boolean") problems.push(`jwt.requireExp must be true or false`);
    else requireExp = value.requireExp;
  }

  const tiers: string[] = [];
  if (value.tiers !== undefined) {
    if (!Array.isArray(value.tiers)) {
      problems.push(`jwt.tiers must be an array of tier names like ["free", "pro"]`);
    } else {
      for (const tier of value.tiers) {
        if (typeof tier !== "string" || !TIER_PATTERN.test(tier) || tier === "default") {
          problems.push(`jwt.tiers contains ${JSON.stringify(tier)}; tier names are lowercase like "pro" and "default" is reserved`);
        } else {
          tiers.push(tier);
          knownTiers.add(tier);
        }
      }
    }
  }
  if (tiers.length > 0 && tierClaim === undefined) {
    problems.push(`jwt.tiers is set but jwt.tierClaim is not, so no token could ever select a tier`);
  }
  if (tierClaim !== undefined && tiers.length === 0) {
    problems.push(`jwt.tierClaim is set but jwt.tiers is empty: list the claim values that are tiers (others get the route's own limit)`);
  }

  if (problems.length > before) return undefined;
  const jwks = fetchesKeys
    ? new JwksSource({
        ...(jwksUrl !== undefined ? { url: jwksUrl } : { discoveryIssuer: issuer }),
        cacheSeconds: jwksCacheSeconds,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      })
    : undefined;
  const summary: JwtSummary = {
    algorithms,
    ...(issuer !== undefined ? { issuer } : {}),
    ...(audience !== undefined ? { audience } : {}),
    clockToleranceSeconds,
    requireExp,
    ...(tierClaim !== undefined ? { tierClaim } : {}),
    tiers,
    ...(secretEnv !== undefined ? { secretEnv } : {}),
    publicKeyFingerprints: fingerprints,
    ...(jwks ? { jwks: jwks.description, jwksCacheSeconds } : {}),
  };
  return {
    summary,
    ...(jwks ? { jwks } : {}),
    verifier: new JwtVerifier({
      algorithms,
      secret,
      publicKeys,
      jwks,
      issuer,
      audience,
      clockToleranceSeconds,
      requireExp,
    }),
  };
}

/**
 * One warning per sliding-window route (or tier) whose limit makes a single
 * client's Redis footprint large, with the measured estimate and the cheaper
 * alternative. Warn, not fail: a high sliding-window limit is a legitimate
 * choice when exact accounting matters more than memory.
 */
export function memoryWarnings(routes: RouteConfig[]): string[] {
  const warnings: string[] = [];
  for (const route of routes) {
    if (route.algorithm !== "sliding-window") continue;
    const limits: Array<[string, number]> = [["", route.limit]];
    for (const [tier, policy] of Object.entries(route.tiers)) limits.push([tier, policy.limit]);
    for (const [tier, limit] of limits) {
      if (limit <= SLIDING_WINDOW_WARN_LIMIT) continue;
      const kb = Math.round((limit * SLIDING_WINDOW_BYTES_PER_ENTRY) / 1024);
      warnings.push(
        `route "${route.id}"${tier ? ` tier "${tier}"` : ""}: sliding-window with limit ${limit} can use about ` +
          `${kb} KB of Redis memory per active client (about ${SLIDING_WINDOW_BYTES_PER_ENTRY} bytes per request ` +
          `in the window). token-bucket uses about 152 bytes per client at any limit.`
      );
    }
  }
  return warnings;
}

/** Read and validate a config file from disk. */
export function loadConfigFile(
  path: string,
  defaults: ConfigDefaults,
  env: NodeJS.ProcessEnv = process.env
): GatewayConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (err) {
    throw new ConfigError(`Could not read GATEWAY_CONFIG file "${path}": ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new ConfigError(`GATEWAY_CONFIG file "${path}" is not valid JSON: ${(err as Error).message}`);
  }
  return parseConfig(parsed, defaults, path, { env, baseDir: dirname(resolvePath(path)) });
}

/**
 * Short, stable hash of what the gateway enforces (routes and key hashes,
 * not the file's comments or where it was read from). Two replicas showing
 * the same version are enforcing the same policy.
 */
export function configVersion(config: GatewayConfig): string {
  // The JWT part is the non-secret summary: algorithms, issuer, audience and
  // public key fingerprints. Rotating a public key therefore changes the
  // version; the HMAC secret's value never enters it.
  const body = JSON.stringify({ routes: config.routes, apiKeys: config.apiKeys, apiKeyTiers: config.apiKeyTiers, jwt: config.jwt?.summary ?? null });
  return createHash("sha256").update(body).digest("hex").slice(0, 12);
}
