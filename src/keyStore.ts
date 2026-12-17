import { createHash, randomBytes } from "node:crypto";
import { crc32 } from "node:zlib";
import type { RedisClient } from "./redisCluster.js";
import { managedApiKeys } from "./metrics.js";

// API keys issued from the admin console or API, instead of written into
// the config file. Before this, giving a new customer a key meant: generate
// a secret, run `npm run hash-key`, paste the hash into GATEWAY_CONFIG,
// reload every replica. Revoking a leaked key was the same edit in reverse,
// and "move acme from free to pro" was a file edit too. That is fine for
// five internal clients and not for a product with sign-ups.
//
// What is stored: only the SHA-256 of each key (the same digest the config
// file uses and the limiter keys on), its name, tier, optional expiry and
// who issued it. The plaintext is returned once, by the call that creates
// it, and never again (as with Unkey, which "stores only a hash", COMPANY.md
// source 31).
//
// Hot path cost: zero Redis calls. Like the overrides (overrides.ts), every
// replica keeps the keys in memory, learns about changes through pub/sub in
// milliseconds, and re-checks on a slow timer. The timer reads one small
// version counter and only re-reads the whole hash when it moved, so 10,000
// keys do not mean a 10,000-field HGETALL every 30 seconds per replica.

export const KEYS_HASH = "gw:apikeys";
/** Field holding a counter bumped by every write; key fields are 64 hex chars, so it cannot collide. */
const VERSION_FIELD = "_v";
export const MAX_MANAGED_KEYS = 10_000;
export const MAX_KEY_NAME_LENGTH = 64;
export const MAX_KEY_LIFETIME_DAYS = 3650;
/** Short public id of a key: the first 16 hex characters of its SHA-256. */
export const KEY_ID_LENGTH = 16;

// Keys look like gwk_<30 random base62><6 base62 CRC32>. The prefix makes a
// leaked key identifiable (GitHub's reason for ghp_: "token prefixes are a
// clear way to make tokens identifiable"; the underscore is not a base64
// character, so a SHA or other encoded data never matches). The checksum lets
// a secret scanner, or this gateway, tell a real key from a typo offline
// (COMPANY.md source 32). 30 base62 characters are about 178 bits of entropy.
export const KEY_PREFIX = "gwk_";
const RANDOM_LENGTH = 30;
const CHECKSUM_LENGTH = 6;
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
export const KEY_PATTERN = new RegExp(`^${KEY_PREFIX}[0-9A-Za-z]{${RANDOM_LENGTH + CHECKSUM_LENGTH}}$`);
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._@-]*$/;

function base62(n: number, width: number): string {
  let out = "";
  for (let i = 0; i < width; i++) {
    out = BASE62[n % 62] + out;
    n = Math.floor(n / 62);
  }
  return out;
}

function randomBase62(length: number): string {
  let out = "";
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      // 248 = 4 * 62: rejecting the top 8 values keeps every character equally likely.
      if (byte < 248 && out.length < length) out += BASE62[byte % 62];
    }
  }
  return out;
}

function checksum(body: string): string {
  return base62(crc32(body) >>> 0, CHECKSUM_LENGTH);
}

/** A new random API key in the gwk_ format. */
export function generateApiKey(): string {
  const body = KEY_PREFIX + randomBase62(RANDOM_LENGTH);
  return body + checksum(body);
}

/** True when the value has the gwk_ shape and its checksum matches (no lookup involved). */
export function isWellFormedApiKey(value: string): boolean {
  if (!KEY_PATTERN.test(value)) return false;
  const body = value.slice(0, -CHECKSUM_LENGTH);
  return checksum(body) === value.slice(-CHECKSUM_LENGTH);
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf-8").digest("hex");
}

export interface ManagedKey {
  /** Hex SHA-256 of the key; the plaintext is never stored. */
  sha256: string;
  name: string;
  tier: string;
  createdAt: number;
  /** Epoch ms, or undefined for a key that does not expire. */
  expiresAt?: number;
  /** Instance id of the replica whose console issued it. */
  createdBy: string;
  note: string;
}

export function keyId(sha256: string): string {
  return sha256.slice(0, KEY_ID_LENGTH);
}

/** Validates a key name typed in the console: printable, short, no control characters. */
export function cleanKeyName(value: unknown): string {
  if (typeof value !== "string") throw new TypeError(`"name" is required, e.g. "acme-production"`);
  const name = value.trim();
  if (name.length === 0 || name.length > MAX_KEY_NAME_LENGTH || !NAME_PATTERN.test(name)) {
    throw new TypeError(
      `"name" must be 1 to ${MAX_KEY_NAME_LENGTH} characters: letters, digits, space, ".", "_", "@" or "-", starting with a letter or digit`
    );
  }
  return name;
}

export function parseManagedKey(field: string, raw: string, now: number): ManagedKey | undefined {
  if (!/^[0-9a-f]{64}$/.test(field)) return undefined;
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const { name, tier, createdAt, expiresAt, createdBy, note } = value;
  if (typeof name !== "string" || typeof tier !== "string" || tier.length === 0) return undefined;
  if (expiresAt !== undefined && (typeof expiresAt !== "number" || expiresAt <= now)) return undefined;
  return {
    sha256: field,
    name,
    tier,
    createdAt: typeof createdAt === "number" ? createdAt : 0,
    ...(typeof expiresAt === "number" ? { expiresAt } : {}),
    createdBy: typeof createdBy === "string" ? createdBy : "",
    note: typeof note === "string" ? note : "",
  };
}

export interface KeyStoreOptions {
  /** Redis hash holding the keys. Tests use their own. */
  key?: string;
  /** How often to check the version counter without a notification. */
  reconcileMs?: number;
}

/**
 * The managed API keys, mirrored in memory on each replica. Without start()
 * it still serves the keys this process wrote, which single-process tests
 * rely on.
 */
export class KeyStore {
  readonly key: string;
  readonly channel: string;
  private entries = new Map<string, ManagedKey>();
  private version: string | null | undefined;
  private subscriber?: RedisClient;
  private timer?: NodeJS.Timeout;
  private refreshing?: Promise<void>;
  private again = false;
  private forceNext = false;
  private loadedOnce = false;
  private readonly reconcileMs: number;
  private lastErrorAt = 0;

  constructor(
    private readonly client: RedisClient,
    options: KeyStoreOptions = {}
  ) {
    this.key = options.key ?? KEYS_HASH;
    this.channel = `${this.key}:changed`;
    this.reconcileMs = options.reconcileMs ?? 30_000;
  }

  /** The managed key with this SHA-256, if it exists and has not expired. One Map lookup. */
  get(sha256: string, now = Date.now()): ManagedKey | undefined {
    const entry = this.entries.get(sha256);
    if (!entry) return undefined;
    if (entry.expiresAt !== undefined && entry.expiresAt <= now) return undefined;
    return entry;
  }

  /** Has this replica read the hash at least once since it started? */
  get loaded(): boolean {
    return this.loadedOnce;
  }

  snapshot(now = Date.now()): ManagedKey[] {
    return [...this.entries.values()].filter((k) => k.expiresAt === undefined || k.expiresAt > now);
  }

  get size(): number {
    return this.entries.size;
  }

  /** Subscribes for change notifications and starts the version check timer. */
  async start(): Promise<void> {
    if (this.timer) return;
    const subscriber = this.client.duplicate();
    this.subscriber = subscriber;
    subscriber.on("error", () => {
      // The reconcile timer covers the gap while this connection is down.
    });
    subscriber.on("message", (channel: string) => {
      if (channel === this.channel) void this.refresh(true);
    });
    subscriber.on("ready", () => {
      subscriber.subscribe(this.channel).then(
        () => this.refresh(true),
        (err: Error) => this.logError("subscribe", err)
      );
    });
    this.client.on("ready", this.onClientReady);
    this.timer = setInterval(() => void this.refresh(false), this.reconcileMs);
    this.timer.unref();
    if (this.client.status === "ready") await this.refresh(true);
  }

  private readonly onClientReady = () => void this.refresh(true);

  async stop(): Promise<void> {
    this.client.off("ready", this.onClientReady);
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const subscriber = this.subscriber;
    this.subscriber = undefined;
    if (subscriber) {
      try {
        await subscriber.quit();
      } catch {
        subscriber.disconnect();
      }
    }
  }

  /**
   * Re-reads the keys. `force` false (the timer) first reads only the version
   * counter and skips the full read when nothing changed. Concurrent calls
   * share one read; on error the last good copy stays in use, so a Redis
   * blip never logs every customer out.
   */
  refresh(force = true): Promise<void> {
    if (force) this.forceNext = true;
    if (this.refreshing) {
      this.again = true;
      return this.refreshing;
    }
    if (this.client.status !== "ready") return Promise.resolve();
    this.refreshing = (async () => {
      try {
        do {
          this.again = false;
          const forced = this.forceNext || !this.loadedOnce;
          this.forceNext = false;
          if (!forced) {
            const version = await this.client.hget(this.key, VERSION_FIELD);
            if (version === this.version) continue;
          }
          const raw = await this.client.hgetall(this.key);
          const now = Date.now();
          const next = new Map<string, ManagedKey>();
          for (const [field, value] of Object.entries(raw)) {
            const parsed = parseManagedKey(field, value, now);
            if (parsed) next.set(field, parsed);
          }
          this.entries = next;
          this.version = raw[VERSION_FIELD] ?? null;
          this.loadedOnce = true;
          managedApiKeys.set(next.size);
        } while (this.again);
      } catch (err) {
        this.logError("refresh", err as Error);
      } finally {
        this.refreshing = undefined;
      }
    })();
    return this.refreshing;
  }

  /**
   * Stores a key. HSET and the version bump run in one MULTI on one Redis
   * key, so they are atomic and land on one slot of a Redis Cluster.
   */
  async put(entry: ManagedKey): Promise<void> {
    const { sha256, ...value } = entry;
    await this.client.multi().hset(this.key, sha256, JSON.stringify(value)).hincrby(this.key, VERSION_FIELD, 1).exec();
    this.entries.set(sha256, entry);
    managedApiKeys.set(this.entries.size);
    await this.notify();
  }

  /** Revokes (deletes) a key. Returns whether it existed. */
  async remove(sha256: string): Promise<boolean> {
    const result = await this.client.multi().hdel(this.key, sha256).hincrby(this.key, VERSION_FIELD, 1).exec();
    const removed = Number(result?.[0]?.[1] ?? 0) === 1;
    this.entries.delete(sha256);
    managedApiKeys.set(this.entries.size);
    await this.notify();
    return removed;
  }

  /** Fresh from Redis, for the console. */
  async list(): Promise<ManagedKey[]> {
    await this.refresh(true);
    return this.snapshot().sort((a, b) => a.name.localeCompare(b.name) || a.createdAt - b.createdAt);
  }

  /** Finds a key by its public id (first 16 hex of the hash). */
  async findById(id: string): Promise<ManagedKey | undefined> {
    if (!new RegExp(`^[0-9a-f]{${KEY_ID_LENGTH}}$`).test(id)) return undefined;
    return (await this.list()).find((k) => keyId(k.sha256) === id);
  }

  private async notify(): Promise<void> {
    try {
      await this.client.publish(this.channel, String(Date.now()));
    } catch (err) {
      this.logError("publish", err as Error);
    }
  }

  private logError(what: string, err: Error): void {
    const now = Date.now();
    if (now - this.lastErrorAt < 10_000) return;
    this.lastErrorAt = now;
    console.error(`[api-keys] ${what} failed: ${err.message}`);
  }
}
