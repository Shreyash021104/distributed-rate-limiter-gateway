import type { Redis } from "ioredis";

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
 */
export async function scanKeys(client: Redis, pattern: string, maxKeys: number): Promise<ScanResult> {
  const found = new Set<string>();
  let cursor = "0";
  do {
    const [next, batch] = await client.scan(cursor, "MATCH", pattern, "COUNT", 1000);
    cursor = next;
    for (const key of batch) {
      if (found.size >= maxKeys) return { keys: [...found], truncated: true };
      found.add(key);
    }
  } while (cursor !== "0");
  return { keys: [...found], truncated: false };
}
