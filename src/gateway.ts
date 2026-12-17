import express from "express";
import type { Express, Request, Response, Router } from "express";
import { createProxyMiddleware } from "http-proxy-middleware";
import type { RedisClient } from "./redisCluster.js";
import { configVersion, type GatewayConfig, type RouteConfig } from "./config.js";

export { configVersion } from "./config.js";
import { configInfo, registry, upstreamErrorsTotal } from "./metrics.js";
import { rateLimitMiddleware } from "./rateLimitMiddleware.js";
import { ApiKeyIndex, buildRoutePolicy, type RoutePolicy } from "./policy.js";
import { ADMIN_PREFIX, createAdminRouter } from "./admin.js";
import { OverrideStore } from "./overrides.js";
import { KeyStore } from "./keyStore.js";
import { redis as defaultRedis } from "./redis.js";

export interface GatewayOptions {
  config: GatewayConfig;
  instanceId: string;
  trustProxy: boolean | number;
  upstreamTimeoutMs: number;
  /** Redis client for the limiters; defaults to the app-wide singleton. */
  redis?: RedisClient;
  /** Whether the limiter's Redis is usable, for /ready. */
  isRedisReady: () => boolean;
  redisStatus: () => string;
  /** Whether a shutdown has started, for /ready. */
  isShuttingDown: () => boolean;
  /** Bearer token for the admin console at /_admin. Absent or empty: no console. */
  adminToken?: string;
  /**
   * Temporary per-client overrides shared through Redis. Defaults to a store
   * on the limiters' Redis that is not subscribed: it applies overrides set
   * through this process only. index.ts passes a started one, so every
   * replica applies every override.
   */
  overrides?: OverrideStore;
  /**
   * API keys issued from the admin console, shared through Redis. Same
   * default as overrides: an unsubscribed store that knows the keys this
   * process issued; index.ts passes a started one.
   */
  keys?: KeyStore;
}

/** The gateway app plus the handle that swaps its route policy at runtime. */
export interface Gateway extends Express {
  /**
   * Replace the live route policy. Requests already inside the old policy
   * finish on it; every request that arrives after this returns uses the new
   * one. There is no moment where neither (or a half-built mix) is serving.
   */
  applyConfig(config: GatewayConfig): void;
  /** The config currently being enforced, and its short content hash. */
  currentConfig(): { config: GatewayConfig; version: string; loadedAt: Date };
}


/**
 * Builds the gateway as an Express app without listening on anything, so
 * tests can drive the real routing, limiting and proxying in-process.
 */
export function createGateway(options: GatewayOptions): Gateway {
  const { instanceId } = options;
  const app = express() as Gateway;
  const overrides = options.overrides ?? new OverrideStore(options.redis ?? defaultRedis);
  const keys = options.keys ?? new KeyStore(options.redis ?? defaultRedis);
  options = { ...options, overrides, keys };

  // The route table lives in its own Router, held in one variable, so a
  // reload is a single reference swap. A request that has already entered
  // the old Router keeps running inside it (its limiters, its proxy) until
  // it finishes; nothing about it is mutated underneath it. That is what
  // makes a reload safe to do under load without draining anything.
  const initial = buildRouter(options.config, options);
  let live = {
    config: options.config,
    router: initial.router,
    policies: initial.policies,
    version: configVersion(options.config),
    loadedAt: new Date(),
  };
  configInfo.reset();
  configInfo.set({ version: live.version }, 1);
  prefetchKeys(options.config);

  app.applyConfig = (config: GatewayConfig) => {
    // Built completely before it is published: if anything here throws, the
    // old policy is untouched and still serving.
    const { router, policies } = buildRouter(config, options);
    // A reload that keeps the same JWKS source keeps its cached keys, so
    // editing a rate limit never makes the next token wait on the IdP.
    config.jwt?.jwks?.adoptFrom(live.config.jwt?.jwks);
    prefetchKeys(config);
    live = { config, router, policies, version: configVersion(config), loadedAt: new Date() };
    configInfo.reset();
    configInfo.set({ version: live.version }, 1);
  };
  app.currentConfig = () => ({ config: live.config, version: live.version, loadedAt: live.loadedAt });

  // Decides what req.ip resolves to, which decides how anonymous traffic is
  // bucketed. See the note in env.ts — this is a correctness setting for the
  // limiter, not a cosmetic one.
  app.set("trust proxy", options.trustProxy);

  // Liveness: is this process running at all? Deliberately does not touch
  // Redis. If it did, a Redis outage would make every replica fail its health
  // check, the orchestrator would restart all of them, and an outage in a
  // dependency the gateway is explicitly designed to survive would turn into
  // an outage of the gateway itself.
  app.get("/health", (_req, res) =>
    res.json({
      ok: true,
      instance: instanceId,
      config: { version: live.version, loadedAt: live.loadedAt.toISOString(), routes: live.config.routes.length },
      // Which signing keys the gateway holds, so "why is every token a 401?"
      // can be answered with one curl. Key material is never included.
      ...(live.config.jwt?.jwks ? { jwks: live.config.jwt.jwks.status() } : {}),
    })
  );

  // Readiness: can this process actually enforce limits? Separate answer, and
  // the one you want when deciding whether to route traffic here in a
  // fail-closed deployment. Fail-open means a not-ready gateway is still
  // useful, so this reports the state rather than forcing a decision.
  app.get("/ready", (_req, res) => {
    const enforcing = options.isRedisReady();
    // Reports not-ready the moment a shutdown starts, before the socket
    // actually closes. That ordering is the whole value of a readiness probe
    // during a deploy: the load balancer sees 503 and stops sending new
    // requests while the process is still able to finish the ones it has.
    const draining = options.isShuttingDown();
    const ready = enforcing && !draining;
    res.status(ready ? 200 : 503).json({
      ready,
      instance: instanceId,
      redis: options.redisStatus(),
      enforcing,
      draining,
    });
  });

  app.get("/metrics", async (_req, res) => {
    res.setHeader("Content-Type", registry.contentType);
    res.send(await registry.metrics());
  });

  // The operator console, only when a token is configured. Mounted before
  // the route table, and /_admin is a reserved path in the config, so no
  // route can shadow it. It reads `live` per call, so a reload shows up in
  // the console immediately.
  if (options.adminToken) {
    app.use(
      ADMIN_PREFIX,
      createAdminRouter({
        token: options.adminToken,
        instanceId,
        redisStatus: options.redisStatus,
        view: () => live,
        overrides,
        keys,
      })
    );
  }

  // Read `live` per request, not once: this is the line that makes a reload
  // visible to the next request.
  app.use((req, res, next) => live.router(req, res, next));

  return app;
}

/**
 * Starts fetching the identity provider's keys as soon as a config is
 * loaded, so the first user request does not pay for the fetch. Errors are
 * logged and counted inside JwksSource; a failure here is not fatal, because
 * the next token with an unknown key retries.
 */
function prefetchKeys(config: GatewayConfig): void {
  const jwks = config.jwt?.jwks;
  if (jwks && !jwks.loaded) void jwks.refresh();
}

/**
 * One complete route table: rate limiter and proxy per route, plus the JSON
 * 404. Limiters are built here, once per config, never per request.
 */
function buildRouter(
  config: GatewayConfig,
  options: GatewayOptions
): { router: Router; policies: Map<string, RoutePolicy> } {
  const router = express.Router();
  const policies = new Map<string, RoutePolicy>();
  const keys = new ApiKeyIndex(config.apiKeys, options.keys);

  // Longest prefix first, so "/api/search" wins over "/api" no matter what
  // order the config file lists them in. Express matches prefixes on path
  // segment boundaries, so "/api" never captures "/apis".
  const ordered = [...config.routes].sort((a, b) => b.path.length - a.path.length);
  for (const route of ordered) {
    const policy = buildRoutePolicy(route, keys, options.redis, config.jwt, options.overrides);
    policies.set(route.id, policy);
    router.use(
      route.path,
      rateLimitMiddleware(policy),
      proxyFor(route, options.upstreamTimeoutMs)
    );
  }

  // Anything no route matched. A JSON 404 rather than Express's HTML page,
  // because every caller of a gateway is a program.
  router.use((req, res) => {
    res.status(404).json({ error: "Not Found", message: `No route configured for ${req.path}` });
  });
  return { router, policies };
}

function proxyFor(route: RouteConfig, upstreamTimeoutMs: number) {
  return createProxyMiddleware<Request, Response>({
    target: route.upstream,
    changeOrigin: true,
    // app.use(prefix) has already stripped the mount path from req.url by
    // the time the proxy sees it, so /api/tb/hello/world arrives upstream as
    // /hello/world. stripPrefix: false forwards the original path instead,
    // for backends that expect to see their own /api/... paths.
    ...(route.stripPrefix ? {} : { pathRewrite: (_path: string, req: Request) => req.originalUrl }),
    //
    // Timeouts are the load-bearing config here. An upstream that accepts
    // the connection and then never answers otherwise holds a gateway
    // socket open forever: measured without these, a request to a hung
    // upstream was still waiting when the client gave up at 25 seconds.
    // A gateway with no upstream deadline hoards its own connections on
    // behalf of a backend that is already failing.
    // proxyTimeout only, deliberately. Its sibling `timeout` applies to the
    // *incoming* socket, and setting both means the incoming one can fire
    // first and destroy the connection without ever reaching the error
    // handler below — the client gets a dead socket instead of a 504, and
    // nothing is logged or counted. Slow clients are a separate concern
    // from slow upstreams; only the latter is what this deadline is for.
    proxyTimeout: upstreamTimeoutMs,
    on: {
      // Without this, an unreachable upstream surfaces as a bare socket
      // error with no log line and no metric — the gateway would be
      // reporting a healthy rate limiter while everything behind it was
      // down. 502 is the accurate code: the limiter said yes, the thing
      // downstream is what failed.
      error: (err, _req, res) => {
        const code = (err as NodeJS.ErrnoException).code ?? "UNKNOWN";
        upstreamErrorsTotal.inc({ algorithm: route.algorithm, code, route: route.id });
        console.error(`[${route.id}] upstream request failed (${code}):`, err.message);
        const response = res as Response;
        if (typeof response.status === "function" && !response.headersSent) {
          // 504 for "the upstream ran out of time", 502 for "the upstream
          // was unreachable or broke the connection". Collapsing both into
          // 502 loses the distinction between a backend that is down and
          // one that is merely too slow — different pages, different fixes.
          const timedOut = code === "ETIMEDOUT" || code === "ECONNRESET";
          // The upstream URL is deliberately not echoed to the client: it is
          // internal topology, and with per-route upstreams it can name
          // private hosts. It is in the log line above.
          response.status(timedOut ? 504 : 502).json({
            error: timedOut ? "Gateway Timeout" : "Bad Gateway",
            route: route.id,
          });
        } else {
          (res as unknown as { destroy: () => void }).destroy();
        }
      },
    },
  });
}

/** ", per <identity>" for the startup log and reload diff; empty for the default. */
export function describeLimitBy(r: RouteConfig): string {
  const missing = r.requireIdentity ? " (required)" : " (else IP)";
  switch (r.limitBy.type) {
    case "auto":
      return "";
    case "ip":
      return ", per IP";
    case "header":
      return `, per header ${r.limitBy.header}${missing}`;
    case "jwt":
      return `, per JWT ${r.limitBy.claim}${missing}`;
  }
}

/** One line per route for the startup log, so the effective policy is visible. */
export function describeRoutes(config: GatewayConfig): string[] {
  return config.routes.map((r) => {
    const tiers = Object.entries(r.tiers)
      .map(([name, t]) => `${name}=${t.limit}/${t.windowSeconds}s`)
      .join(", ");
    return (
      `  ${r.path} -> ${r.upstream}  [${r.algorithm} ${r.limit}/${r.windowSeconds}s, fail ${r.failMode}` +
      `${r.mode === "shadow" ? ", SHADOW (measuring only, never rejects)" : ""}` +
      `${r.requireApiKey ? ", key required" : ""}${tiers ? `, tiers: ${tiers}` : ""}` +
      `${describeLimitBy(r)}]`
    );
  });
}
