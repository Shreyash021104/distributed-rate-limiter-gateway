import express from "express";
import type { Express, Request, Response } from "express";
import { createProxyMiddleware } from "http-proxy-middleware";
import type { Redis } from "ioredis";
import type { GatewayConfig, RouteConfig } from "./config.js";
import { registry, upstreamErrorsTotal } from "./metrics.js";
import { rateLimitMiddleware } from "./rateLimitMiddleware.js";
import { ApiKeyIndex, buildRoutePolicy } from "./policy.js";

export interface GatewayOptions {
  config: GatewayConfig;
  instanceId: string;
  trustProxy: boolean | number;
  upstreamTimeoutMs: number;
  /** Redis client for the limiters; defaults to the app-wide singleton. */
  redis?: Redis;
  /** Whether the limiter's Redis is usable, for /ready. */
  isRedisReady: () => boolean;
  redisStatus: () => string;
  /** Whether a shutdown has started, for /ready. */
  isShuttingDown: () => boolean;
}

/**
 * Builds the gateway as an Express app without listening on anything, so
 * tests can drive the real routing, limiting and proxying in-process.
 */
export function createGateway(options: GatewayOptions): Express {
  const { config, instanceId } = options;
  const app = express();

  // Decides what req.ip resolves to, which decides how anonymous traffic is
  // bucketed. See the note in env.ts — this is a correctness setting for the
  // limiter, not a cosmetic one.
  app.set("trust proxy", options.trustProxy);

  // Liveness: is this process running at all? Deliberately does not touch
  // Redis. If it did, a Redis outage would make every replica fail its health
  // check, the orchestrator would restart all of them, and an outage in a
  // dependency the gateway is explicitly designed to survive would turn into
  // an outage of the gateway itself.
  app.get("/health", (_req, res) => res.json({ ok: true, instance: instanceId }));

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

  const keys = new ApiKeyIndex(config.apiKeys);

  // Longest prefix first, so "/api/search" wins over "/api" no matter what
  // order the config file lists them in. Express matches prefixes on path
  // segment boundaries, so "/api" never captures "/apis".
  const ordered = [...config.routes].sort((a, b) => b.path.length - a.path.length);
  for (const route of ordered) {
    app.use(
      route.path,
      rateLimitMiddleware(buildRoutePolicy(route, keys, options.redis)),
      proxyFor(route, options.upstreamTimeoutMs)
    );
  }

  // Anything no route matched. A JSON 404 rather than Express's HTML page,
  // because every caller of a gateway is a program.
  app.use((req, res) => {
    res.status(404).json({ error: "Not Found", message: `No route configured for ${req.path}` });
  });

  return app;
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

/** One line per route for the startup log, so the effective policy is visible. */
export function describeRoutes(config: GatewayConfig): string[] {
  return config.routes.map((r) => {
    const tiers = Object.entries(r.tiers)
      .map(([name, t]) => `${name}=${t.limit}/${t.windowSeconds}s`)
      .join(", ");
    return (
      `  ${r.path} -> ${r.upstream}  [${r.algorithm} ${r.limit}/${r.windowSeconds}s, fail ${r.failMode}` +
      `${r.requireApiKey ? ", key required" : ""}${tiers ? `, tiers: ${tiers}` : ""}]`
    );
  });
}
