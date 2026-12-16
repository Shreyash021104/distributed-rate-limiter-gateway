import { Cluster, Redis } from "ioredis";
import { env } from "./env.js";
import {
  CLUSTER_MISCONFIGURED_MESSAGE,
  connectedToClusterNode,
  describeClusterNodes,
  isClusterClient,
  redactRedisUrl,
  type RedisClient,
} from "./redisCluster.js";

// The client options below are the difference between fail-open working and
// only appearing to work.
//
// `rateLimitMiddleware` catches limiter errors and lets the request through,
// on the reasoning that a briefly-too-permissive limiter beats a gateway
// that 500s its entire upstream over a Redis hiccup. But with ioredis's
// defaults that catch block barely runs: `enableOfflineQueue` (default true)
// parks commands in an in-memory queue while disconnected instead of
// rejecting them, and `maxRetriesPerRequest` (default 20) keeps them parked
// across twenty reconnect attempts. Measured against a dead Redis with the
// defaults, individual requests took 2.5s, 7.1s, and one still hadn't
// returned after 30 seconds. Every one of those eventually "failed open" —
// which is worthless, because a gateway adding seconds of latency to every
// request is down no matter what status code it returns.
//
// So: reject immediately when disconnected, cap retries at one, and put a
// hard ceiling on any single command. The failure is then a fast, loud,
// countable error the middleware can act on in single-digit milliseconds
// (see scripts/redis-outage-test.mjs, which measures exactly this).
const nodeOptions = {
  maxRetriesPerRequest: 1,
  connectTimeout: env.redisConnectTimeoutMs,
  // Covers the other half of the problem: a Redis that is connected but slow
  // (swapping, blocked on a big key, network stall) would otherwise hold the
  // request open indefinitely. Disconnection is not the only way a dependency
  // hurts you.
  commandTimeout: env.redisCommandTimeoutMs,
};

function createClient(): RedisClient {
  const cluster = env.redisCluster;
  if (!cluster) {
    return new Redis(env.redisUrl, {
      ...nodeOptions,
      enableOfflineQueue: false,
      retryStrategy: (attempt) => Math.min(attempt * 200, 3000),
    });
  }
  // Redis Cluster. The same fail-fast rules, applied at both levels: the
  // cluster rejects commands while it has no slot map instead of queueing
  // them, and every node connection carries the same retry cap and command
  // timeout as the standalone client. A redirection on failover is retried
  // briefly (at most 3 x 50 ms), which keeps a dead shard from becoming
  // seconds of added latency per request. Measured on a local 3-master
  // cluster with one master killed: 100 ms waits gave about 320 ms per
  // request for that shard's clients before failing open.
  return new Cluster(cluster.nodes, {
    enableOfflineQueue: false,
    // One pipeline per node for the admin console's batched reads, instead
    // of one round trip per key (see readBatch in redisCluster.ts).
    enableAutoPipelining: true,
    clusterRetryStrategy: (attempt) => Math.min(attempt * 200, 3000),
    slotsRefreshTimeout: env.redisConnectTimeoutMs,
    maxRedirections: 3,
    retryDelayOnFailover: 50,
    retryDelayOnClusterDown: 50,
    // Managed clusters with TLS (AWS ElastiCache in cluster mode) hand out
    // certificates for hostnames, not the IPs a DNS lookup returns. Skipping
    // the lookup keeps the hostname for certificate checks; this is the fix
    // the ioredis README gives for ElastiCache with TLS.
    ...(cluster.tls ? { dnsLookup: (address: string, callback: (err: null, address: string) => void) => callback(null, address) } : {}),
    redisOptions: {
      ...nodeOptions,
      username: cluster.username,
      password: cluster.password,
      ...(cluster.tls ? { tls: {} } : {}),
    },
  });
}

export const redis: RedisClient = createClient();

/** Where the limiter state lives, for logs and the admin console. Never includes a password. */
export const redisTarget = env.redisCluster ? describeClusterNodes(env.redisCluster) : redactRedisUrl(env.redisUrl);

// During an outage ioredis emits an error per reconnect attempt, several
// times a second. Logging each one buries the rest of the log and costs real
// CPU in the middle of an incident, so collapse them into one line per
// window with a count. Without any listener at all, ioredis prints its own
// "Unhandled error event" spam and the failure stays invisible to metrics.
const ERROR_LOG_INTERVAL_MS = 10_000;
let suppressedErrors = 0;
let lastErrorLoggedAt = 0;

redis.on("error", (err: Error) => {
  suppressedErrors++;
  const now = Date.now();
  if (now - lastErrorLoggedAt < ERROR_LOG_INTERVAL_MS) return;
  const extra = suppressedErrors > 1 ? ` (+${suppressedErrors - 1} more in the last ${ERROR_LOG_INTERVAL_MS / 1000}s)` : "";
  console.error(`[redis] ${err.message}${extra}`);
  lastErrorLoggedAt = now;
  suppressedErrors = 0;
});

// Set when REDIS_URL turned out to be a node of a Redis Cluster. Such a node
// answers MOVED for most keys, which would quietly fail open, so the instance
// says so in the log and reports not ready until it is configured properly.
let misconfiguredForCluster = false;

redis.on("ready", () => {
  if (isClusterClient(redis)) {
    const masters = redis.nodes("master").length;
    console.log(`[redis] connected to Redis Cluster (${masters} masters) via ${redisTarget}`);
    return;
  }
  // The password used to be printed here as part of REDIS_URL.
  console.log(`[redis] connected to ${redisTarget}`);
  const standalone = redis;
  connectedToClusterNode(standalone)
    .then((isClusterNode) => {
      misconfiguredForCluster = isClusterNode;
      if (isClusterNode) console.error(`[redis] ${CLUSTER_MISCONFIGURED_MESSAGE}`);
    })
    .catch(() => {
      // INFO can be disabled by ACLs or renamed by a managed provider; the
      // check is a safety net, so its absence is not an error.
    });
});

/**
 * Whether Redis is currently usable. Used by the readiness probe to
 * distinguish "this process is alive" from "this process can actually
 * enforce limits" — the two are not the same, and a load balancer should be
 * told which one it's looking at.
 */
export function isRedisReady(): boolean {
  return redis.status === "ready" && !misconfiguredForCluster;
}

/** Connection state for /ready and the admin console, naming the cluster misconfiguration when it applies. */
export function redisStatus(): string {
  if (misconfiguredForCluster) return "misconfigured: REDIS_URL is a cluster node, set REDIS_CLUSTER_NODES";
  if (isClusterClient(redis) && redis.status === "ready") return `ready (cluster, ${redis.nodes("master").length} masters)`;
  return redis.status;
}

export async function closeRedis(): Promise<void> {
  try {
    await redis.quit();
  } catch {
    redis.disconnect();
  }
}
