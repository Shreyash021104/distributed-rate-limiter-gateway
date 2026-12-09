import { readFileSync } from "node:fs";
import type { Algorithm } from "./limiters/types.js";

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
  /** Reject requests with no API key, or with one not listed in apiKeys, with 401. */
  requireApiKey: boolean;
  /** Remove the matched prefix before proxying (true) or forward the full path (false). */
  stripPrefix: boolean;
  /** Per-tier overrides of limit/windowSeconds. Keys not in any tier use the route's own limit. */
  tiers: Record<string, TierPolicy>;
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
  /** Where the config came from, for the startup log. */
  source: string;
}

export class ConfigError extends Error {}

const ALGORITHMS: readonly Algorithm[] = ["token-bucket", "sliding-window", "fixed-window"];
const FAIL_MODES: readonly FailMode[] = ["open", "closed"];
// The gateway's own endpoints are mounted before any route, so a route under
// them would never receive traffic. Better to say so at boot than to leave a
// user wondering why /metrics/foo never reaches their backend.
const RESERVED_PATHS = ["/health", "/ready", "/metrics"];
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PATH_PATTERN = /^\/[A-Za-z0-9._~\-/]*$/;
const TIER_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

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
    requireApiKey: false,
    stripPrefix: true,
    tiers: {},
  });
  return {
    routes: [route("tb", "token-bucket"), route("sw", "sliding-window"), route("fw", "fixed-window")],
    apiKeys: [],
    source: "built-in demo routes (set GATEWAY_CONFIG to use your own)",
  };
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate an already-parsed config object. Throws ConfigError listing every problem. */
export function parseConfig(raw: unknown, defaults: ConfigDefaults, source = "inline"): GatewayConfig {
  const problems: string[] = [];

  if (!isObject(raw)) {
    throw new ConfigError(`${source}: config must be a JSON object with a "routes" array`);
  }
  for (const key of Object.keys(raw)) {
    if (!["defaults", "routes", "apiKeys", "$schema", "_comment"].includes(key)) {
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
      "failMode", "requireApiKey", "stripPrefix", "tiers", "_comment",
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
        problems.push(`${tw} is not the tier of any entry in apiKeys`);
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
      requireApiKey: bool(`${where}.requireApiKey`, entry.requireApiKey) ?? defRequire,
      stripPrefix: bool(`${where}.stripPrefix`, entry.stripPrefix) ?? defStrip,
      tiers,
    });
  });

  if (problems.length > 0) {
    throw new ConfigError(
      `Invalid gateway config (${source}):\n` + problems.map((p) => `  - ${p}`).join("\n")
    );
  }
  return { routes, apiKeys, source };
}

/** Read and validate a config file from disk. */
export function loadConfigFile(path: string, defaults: ConfigDefaults): GatewayConfig {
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
  return parseConfig(parsed, defaults, path);
}
