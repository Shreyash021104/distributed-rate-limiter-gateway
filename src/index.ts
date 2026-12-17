import http from "node:http";
import { env } from "./env.js";
import { demoConfig, loadConfigFile } from "./config.js";
import { createGateway, describeRoutes } from "./gateway.js";
import { createConfigReloader } from "./configReload.js";
import { isRedisReady, closeRedis, redisStatus, redis } from "./redis.js";
import { OverrideStore } from "./overrides.js";
import { KeyStore } from "./keyStore.js";

// Set as soon as a shutdown signal arrives so /ready can report it before
// the server stops accepting connections.
let shuttingDown = false;

// Routes come from GATEWAY_CONFIG when set. Without it, the gateway serves
// the three demo routes (/api/tb, /api/sw, /api/fw: one per algorithm, all
// enforcing RATE_LIMIT per RATE_WINDOW_SECONDS), which is what the quick
// start, the proof scripts and the k6 comparison rely on.
const defaults = { upstream: env.upstreamUrl, limit: env.limit, windowSeconds: env.windowSeconds };
const config = env.gatewayConfig ? loadConfigFile(env.gatewayConfig, defaults) : demoConfig(defaults);

// Temporary per-client overrides (set from the admin console on any replica)
// are mirrored in memory here and kept current by Redis pub/sub, so applying
// one costs the request path a Map lookup, not a Redis call.
const overrides = new OverrideStore(redis, { reconcileMs: env.overridesReconcileMs });
void overrides.start();

// API keys issued from the admin console: same mirror-and-notify design, so
// a key issued or revoked on one replica works (or stops working) on every
// replica within milliseconds, with no Redis call per request.
const managedKeys = new KeyStore(redis, { reconcileMs: env.overridesReconcileMs });
void managedKeys.start();

const app = createGateway({
  config,
  instanceId: env.instanceId,
  trustProxy: env.trustProxy,
  upstreamTimeoutMs: env.upstreamTimeoutMs,
  isRedisReady,
  redisStatus,
  isShuttingDown: () => shuttingDown,
  adminToken: env.adminToken,
  overrides,
  keys: managedKeys,
});

for (const warning of config.warnings) console.warn(`[config] warning: ${warning}`);

// Live reload: `kill -HUP <pid>` (or `docker compose kill -s SIGHUP gateway-a`)
// re-reads GATEWAY_CONFIG and swaps the policy in without dropping a single
// in-flight request. With GATEWAY_CONFIG_WATCH=true the file is also polled.
// Only meaningful with a config file; the built-in demo routes have nothing
// to re-read.
const reloader = env.gatewayConfig
  ? createConfigReloader({
      path: env.gatewayConfig,
      defaults,
      current: () => app.currentConfig().config,
      apply: (next) => app.applyConfig(next),
    })
  : undefined;
if (reloader) {
  process.on("SIGHUP", () => reloader.reload("signal"));
  if (env.gatewayConfigWatch) reloader.watch(env.gatewayConfigWatchIntervalMs);
} else {
  process.on("SIGHUP", () =>
    console.log("[config] SIGHUP ignored: no GATEWAY_CONFIG file to reload (serving built-in demo routes)")
  );
}

const server = http.createServer(app);
server.listen(env.port, () => {
  console.log(
    `Gateway [${env.instanceId}] listening on http://localhost:${env.port}\n` +
      `Routes from ${config.source} (version ${app.currentConfig().version}):\n${describeRoutes(config).join("\n")}` +
      (config.apiKeys.length ? `\nAPI keys loaded: ${config.apiKeys.length}` : "") +
      (config.jwt?.jwks
        ? `\nJWT signing keys from ${config.jwt.jwks.description} (cached ${config.jwt.summary.jwksCacheSeconds}s, see /health)`
        : "") +
      (env.adminToken
        ? `\nAdmin console: http://localhost:${env.port}/_admin (token from ADMIN_TOKEN)`
        : "") +
      (reloader
        ? `\nLive reload: send SIGHUP to pid ${process.pid}` +
          (env.gatewayConfigWatch ? `, or edit the file (polled every ${env.gatewayConfigWatchIntervalMs}ms)` : "")
        : "")
  );
});

// A container gets SIGTERM and then, some seconds later, SIGKILL. Without a
// handler the process dies at the first signal, cutting every in-flight
// proxied request mid-response — visible to clients as a connection reset
// during what should be a routine deploy or scale-down.
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  reloader?.stop();
  console.log(`[${env.instanceId}] ${signal} received, draining in-flight requests…`);

  const closeAndExit = () => {
    const force = setTimeout(() => {
      console.error(`[${env.instanceId}] drain exceeded ${env.shutdownGraceMs}ms, forcing exit`);
      process.exit(1);
    }, env.shutdownGraceMs);
    force.unref();

    server.close(async () => {
      await overrides.stop();
      await managedKeys.stop();
      await closeRedis();
      clearTimeout(force);
      console.log(`[${env.instanceId}] shutdown complete`);
      process.exit(0);
    });
  };

  if (env.readinessDrainMs > 0) {
    // Keep the listener open for this window so health checks can actually
    // see the 503 that /ready is now returning, and route traffic elsewhere
    // before the socket disappears.
    console.log(
      `[${env.instanceId}] reporting not-ready for ${env.readinessDrainMs}ms before closing`
    );
    setTimeout(closeAndExit, env.readinessDrainMs).unref();
  } else {
    closeAndExit();
  }
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
