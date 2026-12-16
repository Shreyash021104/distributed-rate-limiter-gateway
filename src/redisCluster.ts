import type { Cluster, Redis } from "ioredis";

// Redis Cluster support. Kept free of any import that opens a connection, so
// env.ts and the tests can use the parsing and batching helpers on their own.
//
// Why this file exists: before it, pointing REDIS_URL at a node of a Redis
// Cluster (AWS ElastiCache with cluster mode on, a self-run 3-master cluster)
// looked fine. The client connected, /ready said 200, and then every client
// whose key hashed to a slot owned by another node got "MOVED <slot>
// <host:port>" from Redis, which the limiter treated as an outage and failed
// open. Measured on a local 3-master cluster (2026-12-16): 4 of 6 API keys
// were never limited at all. The fix is to speak cluster for real: the
// cluster client for the hot path, node-aware batching for the admin reads
// (a pipeline or MGET across slots is refused by the client or by Redis),
// SCAN on every master instead of one, and a loud refusal when REDIS_URL
// points at a cluster node.

/** Either a standalone client or a cluster client. Both run the same custom Lua commands. */
export type RedisClient = Redis | Cluster;

export function isClusterClient(client: RedisClient): client is Cluster {
  return (client as Cluster).isCluster === true;
}

export interface ClusterNodesSetting {
  nodes: { host: string; port: number }[];
  username?: string;
  password?: string;
  tls: boolean;
}

/**
 * Parses REDIS_CLUSTER_NODES: a comma-separated list of seed nodes, each
 * either "host:port" or a redis:// / rediss:// URL. Only a few seeds are
 * needed; the client discovers the rest of the cluster from them. Credentials
 * and TLS come from the URLs and must agree across them, because the cluster
 * client applies one set of connection options to every node it discovers.
 */
export function parseClusterNodes(raw: string): { setting?: ClusterNodesSetting; problem?: string } {
  const entries = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  if (entries.length === 0) return { problem: "REDIS_CLUSTER_NODES is set but lists no nodes" };

  const nodes: ClusterNodesSetting["nodes"] = [];
  const auth = new Set<string>();
  const schemes = new Set<string>();
  let username: string | undefined;
  let password: string | undefined;

  for (const entry of entries) {
    const withScheme = /^[a-z]+:\/\//i.test(entry) ? entry : `redis://${entry}`;
    let url: URL;
    try {
      url = new URL(withScheme);
    } catch {
      return { problem: `REDIS_CLUSTER_NODES entry "${entry}" is not host:port or a redis:// URL` };
    }
    const scheme = url.protocol.replace(":", "");
    if (scheme !== "redis" && scheme !== "rediss") {
      return { problem: `REDIS_CLUSTER_NODES entry "${entry}" must use redis:// or rediss://` };
    }
    const port = url.port === "" ? 6379 : Number(url.port);
    if (!url.hostname || !Number.isInteger(port) || port < 1 || port > 65535) {
      return { problem: `REDIS_CLUSTER_NODES entry "${entry}" needs a host and a valid port` };
    }
    if (url.pathname !== "" && url.pathname !== "/" && url.pathname !== "/0") {
      // Cluster mode has only database 0; a URL asking for another one is a
      // config copied from a standalone setup and would silently be ignored.
      return { problem: `REDIS_CLUSTER_NODES entry "${entry}" selects a database; Redis Cluster only has database 0` };
    }
    schemes.add(scheme);
    const user = decodeURIComponent(url.username);
    const pass = decodeURIComponent(url.password);
    if (user || pass) {
      auth.add(`${user}\u0000${pass}`);
      username = user || undefined;
      password = pass || undefined;
    }
    // URL keeps IPv6 hosts in brackets; the socket wants them bare.
    nodes.push({ host: url.hostname.replace(/^\[(.*)\]$/, "$1"), port });
  }

  if (schemes.size > 1) {
    return { problem: "REDIS_CLUSTER_NODES mixes redis:// and rediss://; use TLS for all nodes or none" };
  }
  if (auth.size > 1) {
    return { problem: "REDIS_CLUSTER_NODES entries carry different credentials; a cluster uses one set for every node" };
  }
  return { setting: { nodes, username, password, tls: schemes.has("rediss") } };
}

/** A description safe for logs and the admin console: hosts and ports, never credentials. */
export function describeClusterNodes(setting: ClusterNodesSetting): string {
  const list = setting.nodes.map((n) => (n.host.includes(":") ? `[${n.host}]:${n.port}` : `${n.host}:${n.port}`));
  return `${setting.tls ? "rediss" : "redis"} cluster seeds ${list.join(", ")}`;
}

/** Strips any password from a redis:// URL before it is logged. */
export function redactRedisUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.password) url.password = "***";
    return url.toString();
  } catch {
    return "(invalid URL)";
  }
}

export type Command = [name: string, ...args: (string | number)[]];

/**
 * Runs read commands for many keys with as few round trips as the topology
 * allows, and returns their replies in order.
 *
 * Standalone: one pipeline, one round trip.
 *
 * Cluster: a single pipeline is refused by the client unless every key lives
 * on the same node ("All keys in the pipeline should belong to the same slots
 * allocation group"), and MGET across slots is refused by Redis itself
 * ("CROSSSLOT Keys in request don't hash to the same slot"). Sending the
 * commands individually and letting the client's auto-pipelining group them
 * gives one pipeline per node instead, so the cost grows with the number of
 * masters, not with the number of keys.
 */
export async function readBatch(client: RedisClient, commands: Command[]): Promise<unknown[]> {
  if (commands.length === 0) return [];
  if (isClusterClient(client)) {
    return Promise.all(commands.map(([name, ...args]) => client.call(name, ...args)));
  }
  const replies = (await client.pipeline(commands).exec()) ?? [];
  return replies.map(([err, value]) => {
    if (err) throw err;
    return value;
  });
}

/**
 * True when a standalone connection has landed on a node that has cluster
 * mode on. Such a node answers MOVED for every key whose slot it does not
 * own, so treating it as a plain Redis would leave most clients unlimited.
 */
export async function connectedToClusterNode(client: Redis): Promise<boolean> {
  const info = await client.info("cluster");
  return /^cluster_enabled:1\s*$/m.test(info);
}

export const CLUSTER_MISCONFIGURED_MESSAGE =
  "REDIS_URL points at a Redis Cluster node. Requests for keys on other nodes would fail with MOVED " +
  "and be let through unlimited. Set REDIS_CLUSTER_NODES to the cluster's nodes (or its configuration " +
  "endpoint) instead. Until then this instance reports not ready.";
