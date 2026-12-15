import { createHash, timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type Response, type Router } from "express";
import type { GatewayConfig, RouteConfig } from "./config.js";
import { boundKeyMaterial } from "./identity.js";
import { isInspectable, type BudgetSnapshot, type InspectableLimiter } from "./limiters/types.js";
import { adminRequestsTotal } from "./metrics.js";
import { DEFAULT_TIER, type RoutePolicy } from "./routePolicy.js";
import { ADMIN_APP_CSS, ADMIN_APP_JS, ADMIN_PAGE_HTML } from "./adminPage.js";

// The operator console. The question it answers is the one every rate
// limiter eventually gets asked by a support ticket: "customer X says they
// are being throttled; are they, how much budget do they have, and can you
// unblock them?" Without this the honest answer was "send a request and read
// the RateLimit headers" (which spends one of their requests) or "open
// redis-cli and decode the key layout by hand". Kong users have asked for the
// same thing and been told there is no such option; Tyk ships it as "Reset
// Quota" (COMPANY.md, sources 22 to 24).
//
// Because every replica's counters live in the same Redis, any one replica's
// console shows the global truth, and a reset on one is a reset everywhere.
//
// Security model, in order:
//  - Off unless ADMIN_TOKEN is set. Off means /_admin is an ordinary 404.
//  - Every /api call needs "Authorization: Bearer <ADMIN_TOKEN>", compared in
//    constant time over SHA-256 digests (equal length, so no length leak).
//  - The token is never put in a cookie, so a page on another site cannot
//    make the browser send it: no CSRF surface. The console page keeps it in
//    sessionStorage and sends it as a header.
//  - Responses are no-store, nosniff, never framed, and the page runs under a
//    CSP with no inline script, so a client identity rendered in the table
//    (which a client chose) cannot become script.
//  - Nothing secret is returned: API keys appear as name and tier plus the
//    first 8 hex characters of their hash; the JWT section is the existing
//    non-secret summary.

export const ADMIN_PREFIX = "/_admin";
/** Most Redis keys one "clients" call will look at, so a click has a bounded cost. */
export const MAX_SCANNED_KEYS = 5000;
const MAX_LISTED_CLIENTS = 500;
const CLIENT_PREFIXES = ["key:", "ip:", "hdr:", "jwt:"] as const;
const API_KEY_CLIENT = /^key:[0-9a-f]{64}$/;

export interface AdminView {
  config: GatewayConfig;
  version: string;
  loadedAt: Date;
  policies: ReadonlyMap<string, RoutePolicy>;
}

export interface AdminOptions {
  token: string;
  instanceId: string;
  redisStatus: () => string;
  /** The live policy, read per request so a config reload shows up at once. */
  view: () => AdminView;
}

type Action = "overview" | "clients" | "budget" | "reset";

class BadRequest extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message);
  }
}

const digest = (value: string) => createHash("sha256").update(value, "utf-8").digest();

function securityHeaders(res: Response, page = false): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    page
      ? "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; " +
          "frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
      : "default-src 'none'; frame-ancestors 'none'"
  );
}

/** Tier names a client can be counted under on this config: API-key tiers, JWT tiers, default. */
function knownTiers(config: GatewayConfig): Set<string> {
  return new Set([DEFAULT_TIER, ...config.apiKeys.map((k) => k.tier), ...(config.jwt?.summary.tiers ?? [])]);
}

/** Same fallback as the request path: a tier with no override on this route uses the route's own limit. */
function limiterFor(policy: RoutePolicy, tier: string): InspectableLimiter {
  const limiter = policy.tierLimiters?.get(tier) ?? policy.tierLimiters?.get(DEFAULT_TIER);
  if (!limiter || !isInspectable(limiter)) throw new BadRequest("This route's limiter cannot be inspected", 500);
  return limiter;
}

/** A human label for a client identity, naming API keys from the config instead of showing a hash. */
export function describeClient(client: string, config: GatewayConfig): string {
  if (client.startsWith("key:")) {
    const hash = client.slice(4);
    const entry = config.apiKeys.find((k) => k.sha256 === hash);
    return entry ? `API key "${entry.name}"` : `unlisted API key ${hash.slice(0, 8)}`;
  }
  if (client.startsWith("ip:")) return `IP ${client.slice(3)}`;
  if (client.startsWith("hdr:")) return `header ${client.slice(4)}`;
  if (client.startsWith("jwt:")) return `token subject ${client.slice(4)}`;
  return client;
}

function routeSummary(route: RouteConfig) {
  return {
    id: route.id,
    path: route.path,
    upstream: route.upstream,
    algorithm: route.algorithm,
    limit: route.limit,
    windowSeconds: route.windowSeconds,
    mode: route.mode,
    failMode: route.failMode,
    requireApiKey: route.requireApiKey,
    limitBy: route.limitBy,
    requireIdentity: route.requireIdentity,
    tiers: route.tiers,
  };
}

interface Target {
  route: RouteConfig;
  policy: RoutePolicy;
  tier: string;
  client: string;
}

/**
 * Who an admin call is about. Either an API key by its config name (the
 * console's dropdown; the operator never handles the customer's secret), or
 * an explicit tier plus client identity as it appears in the clients list.
 */
function resolveTarget(view: AdminView, routeId: string, input: Record<string, unknown>): Target {
  const route = view.config.routes.find((r) => r.id === routeId);
  const policy = view.policies.get(routeId);
  if (!route || !policy) throw new BadRequest(`No route with id "${routeId}"`, 404);

  if (input.apiKey !== undefined) {
    if (typeof input.apiKey !== "string") throw new BadRequest(`"apiKey" must be the name of an entry in apiKeys`);
    const entry = view.config.apiKeys.find((k) => k.name === input.apiKey);
    if (!entry) throw new BadRequest(`No API key named "${input.apiKey}" in the config`, 404);
    return { route, policy, tier: entry.tier, client: `key:${entry.sha256}` };
  }

  const tier = input.tier === undefined || input.tier === "" ? DEFAULT_TIER : input.tier;
  if (typeof tier !== "string" || !knownTiers(view.config).has(tier)) {
    throw new BadRequest(`"tier" must be one of: ${[...knownTiers(view.config)].join(", ")}`);
  }
  const raw = input.client;
  if (typeof raw !== "string" || raw.length > 1024) {
    throw new BadRequest(`"client" is required, e.g. "ip:203.0.113.7", "jwt:user-42" or "hdr:tenant-a"`);
  }
  const prefix = CLIENT_PREFIXES.find((p) => raw.startsWith(p));
  if (!prefix || raw.length === prefix.length) {
    throw new BadRequest(`"client" must start with one of ${CLIENT_PREFIXES.join(", ")}, e.g. "ip:203.0.113.7"`);
  }
  if (prefix === "key:" && !API_KEY_CLIENT.test(raw)) {
    // A raw API key would never match: Redis holds only its SHA-256.
    throw new BadRequest(`look API keys up by name with "apiKey", not by the key itself`);
  }
  // The request path bounds long values the same way, so a long subject
  // typed here lands on the same Redis key the request used.
  const client = prefix === "key:" ? raw : prefix + boundKeyMaterial(raw.slice(prefix.length));
  return { route, policy, tier, client };
}

function budgetJson(target: Target, snapshot: BudgetSnapshot, config: GatewayConfig) {
  return {
    route: target.route.id,
    tier: target.tier,
    client: target.client,
    label: describeClient(target.client, config),
    ...snapshot,
    limited: snapshot.remaining < 1,
  };
}

export function createAdminRouter(options: AdminOptions): Router {
  const router = express.Router();
  const expected = digest(options.token);

  const authorized = (req: Request): boolean => {
    const header = req.header("authorization") ?? "";
    const match = /^Bearer (\S+)$/.exec(header);
    return match !== null && timingSafeEqual(digest(match[1]!), expected);
  };

  // The page and its assets carry no data, so they are served without the
  // token: the token is typed into the page, which then calls the API.
  router.get(["/", ""], (_req, res) => {
    securityHeaders(res, true);
    res.type("html").send(ADMIN_PAGE_HTML);
  });
  router.get("/app.js", (_req, res) => {
    securityHeaders(res);
    res.type("application/javascript").send(ADMIN_APP_JS);
  });
  router.get("/app.css", (_req, res) => {
    securityHeaders(res);
    res.type("text/css").send(ADMIN_APP_CSS);
  });

  const deny = (action: Action, res: Response) => {
    adminRequestsTotal.inc({ action, result: "unauthorized" });
    res.setHeader("WWW-Authenticate", 'Bearer realm="gateway-admin"');
    res.status(401).json({ error: "Unauthorized", message: "Send Authorization: Bearer <ADMIN_TOKEN>" });
  };
  /** Checked before any body is parsed, so an unauthenticated caller costs a hash and nothing else. */
  const gate = (action: Action) => (req: Request, res: Response, next: NextFunction) => {
    securityHeaders(res);
    if (authorized(req)) next();
    else deny(action, res);
  };

  const api = (action: Action, handler: (req: Request, res: Response) => Promise<unknown>) =>
    async (req: Request, res: Response, _next: NextFunction) => {
      securityHeaders(res);
      if (!authorized(req)) {
        deny(action, res);
        return;
      }
      try {
        const body = await handler(req, res);
        adminRequestsTotal.inc({ action, result: "ok" });
        res.json(body);
      } catch (err) {
        if (err instanceof BadRequest) {
          adminRequestsTotal.inc({ action, result: "invalid" });
          const error = err.status === 404 ? "Not Found" : err.status >= 500 ? "Internal Server Error" : "Bad Request";
          res.status(err.status).json({ error, message: err.message });
          return;
        }
        // Almost always Redis being down or slow: the console is read from
        // Redis, so say that rather than a bare 500.
        adminRequestsTotal.inc({ action, result: "error" });
        console.error(`[admin] ${action} failed:`, err);
        res.setHeader("Retry-After", "1");
        res.status(503).json({
          error: "Service Unavailable",
          message: `Could not read rate-limit state from Redis (${(err as Error).message})`,
        });
      }
    };

  router.get(
    "/api/overview",
    api("overview", async () => {
      const view = options.view();
      return {
        instance: options.instanceId,
        redis: options.redisStatus(),
        config: { version: view.version, loadedAt: view.loadedAt.toISOString(), source: view.config.source },
        routes: view.config.routes.map(routeSummary),
        apiKeys: view.config.apiKeys.map((k) => ({ name: k.name, tier: k.tier, sha256Prefix: k.sha256.slice(0, 8) })),
        tiers: [...knownTiers(view.config)],
        ...(view.config.jwt ? { jwt: view.config.jwt.summary } : {}),
        warnings: view.config.warnings,
      };
    })
  );

  router.get(
    "/api/routes/:route/clients",
    api("clients", async (req) => {
      const view = options.view();
      const routeId = String(req.params.route);
      const route = view.config.routes.find((r) => r.id === routeId);
      const policy = view.policies.get(routeId);
      if (!route || !policy) throw new BadRequest(`No route with id "${routeId}"`, 404);
      const maxRaw = req.query.max === undefined ? 50 : Number(req.query.max);
      if (!Number.isInteger(maxRaw) || maxRaw < 1 || maxRaw > MAX_LISTED_CLIENTS) {
        throw new BadRequest(`"max" must be an integer from 1 to ${MAX_LISTED_CLIENTS}`);
      }

      // Every tier of a route shares the route's prefix and algorithm, so one
      // scan finds all of them; each key is then read by its own tier's
      // limiter, because tiers can have different windows.
      const base = limiterFor(policy, DEFAULT_TIER);
      const prefix = `${route.id}:`;
      const scan = await base.scan(prefix, MAX_SCANNED_KEYS);
      const byTier = new Map<string, string[]>();
      for (const redisKey of scan.keys) {
        const tierEnd = redisKey.indexOf(":", 3 + prefix.length);
        if (tierEnd < 0) continue;
        const tier = redisKey.slice(3 + prefix.length, tierEnd);
        const logical = limiterFor(policy, tier).logicalKey(redisKey);
        if (logical === undefined) continue;
        const list = byTier.get(tier) ?? [];
        list.push(logical);
        byTier.set(tier, list);
      }
      const clients: Array<ReturnType<typeof budgetJson>> = [];
      for (const [tier, keys] of byTier) {
        const snapshots = await limiterFor(policy, tier).peekMany(keys);
        snapshots.forEach((snapshot, i) => {
          if (!snapshot.tracked) return;
          const client = keys[i]!.slice(prefix.length + tier.length + 1);
          clients.push(budgetJson({ route, policy, tier, client }, snapshot, view.config));
        });
      }
      // Most constrained first: that is who the support ticket is about.
      clients.sort((a, b) => a.remaining / a.limit - b.remaining / b.limit || b.resetMs - a.resetMs);
      return {
        route: route.id,
        mode: route.mode,
        total: clients.length,
        limited: clients.filter((c) => c.limited).length,
        clients: clients.slice(0, maxRaw),
        scannedKeys: scan.keys.length,
        truncated: scan.truncated,
      };
    })
  );

  router.get(
    "/api/routes/:route/budget",
    api("budget", async (req) => {
      const view = options.view();
      const target = resolveTarget(view, String(req.params.route), req.query as Record<string, unknown>);
      const [snapshot] = await limiterFor(target.policy, target.tier).peekMany([
        `${target.route.id}:${target.tier}:${target.client}`,
      ]);
      return budgetJson(target, snapshot!, view.config);
    })
  );

  router.post(
    "/api/routes/:route/reset",
    gate("reset"),
    express.json({ limit: "4kb" }),
    api("reset", async (req) => {
      const view = options.view();
      if (typeof req.body !== "object" || req.body === null) {
        throw new BadRequest(`send a JSON body like {"tier": "default", "client": "ip:203.0.113.7"} or {"apiKey": "acme"}`);
      }
      const target = resolveTarget(view, String(req.params.route), req.body as Record<string, unknown>);
      const limiter = limiterFor(target.policy, target.tier);
      const key = `${target.route.id}:${target.tier}:${target.client}`;
      const deleted = await limiter.reset(key);
      // An audit line per reset: it changes who is allowed through, so it
      // should be findable in the logs afterwards.
      console.log(
        `[admin] budget reset: route=${target.route.id} tier=${target.tier} ` +
          `client=${describeClient(target.client, view.config)} (${deleted ? "state deleted" : "already full"})`
      );
      const [snapshot] = await limiter.peekMany([key]);
      return { reset: deleted > 0, ...budgetJson(target, snapshot!, view.config) };
    })
  );

  // Unknown admin paths, and JSON parse failures from express.json.
  router.use((req: Request, res: Response) => {
    securityHeaders(res);
    res.status(404).json({ error: "Not Found", message: `No admin endpoint ${req.method} ${req.path}` });
  });
  router.use((err: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    securityHeaders(res);
    res.status(err.status ?? 400).json({ error: "Bad Request", message: "Body must be valid JSON, at most 4 KB" });
  });
  return router;
}
