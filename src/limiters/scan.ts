import type { Redis } from "ioredis";
import { isClusterClient, type RedisClient } from "../redisCluster.js";

export interface ScanResult {
  /** Distinct Redis keys found, at most `maxKeys`. */
  keys: string[];
  /** True when SCAN stopped at the cap before walking the whole keyspace. */
  truncated: boolean;
}

/**
 * Walks the keyspace with SCAN (never KEYS, which blocks Redis for every
 * other client while it runs) and stops after `maxKeys` matches, so one
 * click in the admin console costs a bounded amount of Redis time however
 * many clients exist. SCAN can return a key twice; a Set removes repeats.
 *
 * In a cluster, SCAN only walks the node it is sent to (measured: a cluster
 * client's SCAN saw 2 of 4 keys on a 3-master cluster), so each master is
 * scanned in turn, sharing one cap. Replicas are skipped: they hold copies
 * of keys a master already returned.
 */
export async function scanKeys(client: RedisClient, pattern: string, maxKeys: number): Promise<ScanResult> {
  const found = new Set<string>();
  const nodes: Redis[] = isClusterClient(client) ? client.nodes("master") : [client];
  for (const node of nodes) {
    let cursor = "0";
    do {
      const [next, batch] = await node.scan(cursor, "MATCH", pattern, "COUNT", 1000);
      cursor = next;
      for (const key of batch) {
        if (found.has(key)) continue;
        if (found.size >= maxKeys) return { keys: [...found], truncated: true };
        found.add(key);
      }
    } while (cursor !== "0");
  }
  return { keys: [...found], truncated: false };
}
