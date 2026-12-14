import { createPublicKey, createHash, type JsonWebKeyInput, type KeyObject } from "node:crypto";
import { jwksKeys, jwksRefreshesTotal } from "./metrics.js";

// Signing keys fetched from the identity provider, instead of PEM files.
//
// Every mainstream identity provider (Auth0, Okta, Cognito, Keycloak, Entra
// ID, Google, Clerk) publishes its public signing keys as a JSON Web Key Set
// (RFC 7517) at a URL, and rotates them on its own schedule. With PEM files
// the operator has to notice a rotation, download the new key, and reload
// every replica before the first token signed with it arrives; miss that and
// every user is a 401. Kong's open-source JWT plugin has the same gap (users
// asked for JWKS in 2018 and 2023; the answer was the commercial OIDC
// plugin), see COMPANY.md.
//
// How this follows the identity providers' own guidance (Auth0's JWKS page):
//  - Cache the set (default 10 minutes) instead of fetching per request.
//  - A token whose `kid` is not in the cached set triggers one refetch, but
//    at most once per `minRefreshSeconds`, so random kids from an attacker
//    cannot turn the gateway into a traffic generator against the IdP, whose
//    JWKS endpoint is itself rate limited.
//  - When the cache is old, it is refreshed in the background while the old
//    keys keep verifying (stale-while-revalidate), and a failed refresh keeps
//    the last good set: an IdP blip must not log everyone out.
//
// With `discovery`, the JWKS URL itself is read from the issuer's OpenID
// Connect discovery document, and that document's `issuer` must equal the
// configured issuer exactly (OpenID Connect Discovery 1.0, section 4.3), so a
// discovery document cannot redirect trust to another issuer's keys.

/** Hard limits on what the IdP may send back, so a bad URL cannot exhaust memory. */
export const MAX_JWKS_BYTES = 512 * 1024;
export const MAX_JWKS_KEYS = 100;

export interface JwksKey {
  kid?: string;
  /** The JWK's own "alg", when present: the key is then only used for that algorithm. */
  alg?: string;
  key: KeyObject;
}

export interface JwksSourceOptions {
  /** Direct JWKS URL. Exactly one of url and discoveryIssuer is set. */
  url?: string;
  /** Issuer whose /.well-known/openid-configuration names the JWKS URL. */
  discoveryIssuer?: string;
  cacheSeconds: number;
  /** Minimum time between two fetches triggered by unknown kids. */
  minRefreshSeconds?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  logError?: (line: string) => void;
}

export interface JwksStatus {
  source: string;
  keys: number;
  fetchedAt?: string;
  lastError?: string;
}

class JwksError extends Error {}

/**
 * Validates a URL the gateway will fetch keys from. https is required, except
 * for loopback hosts (a local IdP in development and tests): fetching signing
 * keys over plain http lets anyone on the path substitute their own key and
 * mint tokens for any user.
 */
export function jwksUrlProblem(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "is not a valid URL";
  }
  if (url.protocol === "https:") return undefined;
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol === "http:" && loopback) return undefined;
  return "must use https (plain http is only allowed for localhost)";
}

/** Short fingerprint of a public key, the same form used for PEM files. */
export function keyFingerprint(key: KeyObject): string {
  return createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("hex").slice(0, 16);
}

/** Parses a JWKS document into usable verification keys. Unusable entries are skipped, not fatal. */
export function parseJwks(doc: unknown): { keys: JwksKey[]; skipped: number } {
  if (typeof doc !== "object" || doc === null || !Array.isArray((doc as { keys?: unknown }).keys)) {
    throw new JwksError('response is not a JWKS (expected {"keys": [...]})');
  }
  const entries = (doc as { keys: unknown[] }).keys;
  if (entries.length > MAX_JWKS_KEYS) throw new JwksError(`JWKS has ${entries.length} keys (max ${MAX_JWKS_KEYS})`);
  const keys: JwksKey[] = [];
  let skipped = 0;
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) {
      skipped++;
      continue;
    }
    const jwk = entry as Record<string, unknown>;
    // Only signature keys of the two families the verifier supports. "oct"
    // (symmetric) entries are refused outright: a shared secret has no
    // business being published, and accepting one would reopen algorithm
    // confusion.
    if ((jwk.kty !== "RSA" && jwk.kty !== "EC") || (jwk.use !== undefined && jwk.use !== "sig")) {
      skipped++;
      continue;
    }
    try {
      // Only the public members are passed on, so a JWKS that mistakenly
      // includes private parts ("d") still yields a public key object.
      const pub =
        jwk.kty === "RSA"
          ? { kty: "RSA", n: jwk.n, e: jwk.e }
          : { kty: "EC", crv: jwk.crv, x: jwk.x, y: jwk.y };
      const key = createPublicKey({ key: pub as JsonWebKeyInput["key"], format: "jwk" });
      // RFC 7518 section 3.3: RSA keys for RS256 and up must be at least 2048
      // bits. A shorter modulus (or garbage that happens to decode) is skipped.
      const bits = key.asymmetricKeyDetails?.modulusLength;
      if (jwk.kty === "RSA" && (bits === undefined || bits < 2048)) {
        skipped++;
        continue;
      }
      keys.push({
        ...(typeof jwk.kid === "string" && jwk.kid ? { kid: jwk.kid } : {}),
        ...(typeof jwk.alg === "string" && jwk.alg ? { alg: jwk.alg } : {}),
        key,
      });
    } catch {
      skipped++;
    }
  }
  return { keys, skipped };
}

export class JwksSource {
  private keys: JwksKey[] = [];
  private fetchedAt = 0;
  /** When a fetch was last triggered by an unknown kid (only those are throttled). */
  private lastUnknownKidFetchAt = 0;
  private lastError: string | undefined;
  private inflight: Promise<void> | undefined;
  private jwksUrl: string | undefined;
  private readonly cacheMs: number;
  private readonly minRefreshMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly logError: (line: string) => void;

  constructor(private readonly options: JwksSourceOptions) {
    this.jwksUrl = options.url;
    this.cacheMs = options.cacheSeconds * 1000;
    this.minRefreshMs = (options.minRefreshSeconds ?? 30) * 1000;
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.logError = options.logError ?? ((line) => console.error(line));
  }

  /** Where keys come from, for logs, the reload diff and /health. */
  get description(): string {
    return this.options.url ?? `discovery:${this.options.discoveryIssuer}`;
  }

  /** True once a key set has been loaded at least once. */
  get loaded(): boolean {
    return this.fetchedAt > 0;
  }

  /**
   * Keys that may verify a token with this kid and alg. A token with a kid
   * is only checked against the key with that kid (that is what kid is for);
   * a token without one is checked against every key, which is what an IdP
   * with a single key and no kids expects.
   */
  keysFor(kid: string | undefined, alg: string): KeyObject[] {
    this.refreshIfStale();
    return this.keys
      .filter((k) => (kid === undefined ? true : k.kid === kid))
      .filter((k) => k.alg === undefined || k.alg === alg)
      .map((k) => k.key);
  }

  hasKid(kid: string): boolean {
    return this.keys.some((k) => k.kid === kid);
  }

  /**
   * Called when a token's kid is not in the cached set, or nothing is loaded
   * yet. Fetches at most once per minRefreshSeconds; concurrent callers share
   * one fetch. Resolves to whether a fetch was actually done.
   */
  async refreshForUnknownKid(): Promise<boolean> {
    if (this.inflight) {
      await this.inflight;
      return true;
    }
    // Only fetches caused by unknown kids count towards the throttle. The
    // boot prefetch and the scheduled refresh do not: otherwise a rotation
    // that lands within minRefreshSeconds of boot would be refused until the
    // interval ran out, with every new token a 401 meanwhile.
    if (this.lastUnknownKidFetchAt > 0 && this.now() - this.lastUnknownKidFetchAt < this.minRefreshMs) {
      jwksRefreshesTotal.inc({ result: "throttled" });
      return false;
    }
    this.lastUnknownKidFetchAt = this.now();
    await this.refresh();
    return true;
  }

  /** Fetches now (single-flight). Never throws: errors are kept in status(). */
  refresh(): Promise<void> {
    if (!this.inflight) {
      this.inflight = this.load()
        .then(({ keys, skipped }) => {
          this.keys = keys;
          this.fetchedAt = this.now();
          this.lastError = undefined;
          jwksRefreshesTotal.inc({ result: "success" });
          jwksKeys.set(keys.length);
          if (skipped > 0) {
            this.logError(`[jwt] ${this.description}: ignored ${skipped} JWKS entr${skipped === 1 ? "y" : "ies"} that are not RSA/EC signature keys`);
          }
        })
        .catch((err: unknown) => {
          this.lastError = err instanceof Error ? err.message : String(err);
          jwksRefreshesTotal.inc({ result: "error" });
          this.logError(
            `[jwt] could not fetch signing keys from ${this.description}: ${this.lastError}` +
              (this.loaded ? ` (still using the ${this.keys.length} keys fetched earlier)` : "")
          );
        })
        .finally(() => {
          this.inflight = undefined;
        });
    }
    return this.inflight;
  }

  /** Takes over an equivalent source's keys on a config reload, so a reload never empties the cache. */
  adoptFrom(other: JwksSource | undefined): void {
    if (!other || other.description !== this.description || !other.loaded) return;
    this.keys = other.keys;
    this.fetchedAt = other.fetchedAt;
    this.lastUnknownKidFetchAt = other.lastUnknownKidFetchAt;
    this.jwksUrl = other.jwksUrl;
  }

  status(): JwksStatus {
    return {
      source: this.description,
      keys: this.keys.length,
      ...(this.loaded ? { fetchedAt: new Date(this.fetchedAt).toISOString() } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  private refreshIfStale(): void {
    if (this.loaded && this.now() - this.fetchedAt > this.cacheMs && !this.inflight) {
      // Background: the request in hand keeps using the current keys.
      void this.refresh();
    }
  }

  private async load(): Promise<{ keys: JwksKey[]; skipped: number }> {
    if (!this.jwksUrl) this.jwksUrl = await this.discover();
    return parseJwks(await this.getJson(this.jwksUrl));
  }

  private async discover(): Promise<string> {
    const issuer = this.options.discoveryIssuer as string;
    const doc = await this.getJson(`${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`);
    if (typeof doc !== "object" || doc === null) throw new JwksError("discovery document is not a JSON object");
    const { issuer: docIssuer, jwks_uri: jwksUri } = doc as Record<string, unknown>;
    if (docIssuer !== issuer) {
      throw new JwksError(`discovery document issuer ${JSON.stringify(docIssuer)} does not match the configured issuer`);
    }
    if (typeof jwksUri !== "string") throw new JwksError("discovery document has no jwks_uri");
    const problem = jwksUrlProblem(jwksUri);
    if (problem) throw new JwksError(`discovery jwks_uri ${problem}`);
    return jwksUri;
  }

  private async getJson(url: string): Promise<unknown> {
    let res: Response;
    try {
      // No redirects: the configured URL (or the discovered one) is the only
      // place keys are trusted from.
      res = await this.fetchImpl(url, {
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: { accept: "application/json" },
      });
    } catch (err) {
      const e = err as Error;
      throw new JwksError(`request to ${url} failed: ${e.name === "TimeoutError" ? `timed out after ${this.timeoutMs}ms` : e.message}`);
    }
    if (!res.ok) throw new JwksError(`GET ${url} returned HTTP ${res.status}`);
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > MAX_JWKS_BYTES) throw new JwksError(`response from ${url} is larger than ${MAX_JWKS_BYTES} bytes`);
    // Read with a running byte count, so a server that sends no
    // Content-Length still cannot make the gateway buffer more than the cap.
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_JWKS_BYTES) {
          await reader.cancel();
          throw new JwksError(`response from ${url} is larger than ${MAX_JWKS_BYTES} bytes`);
        }
        chunks.push(value);
      }
    }
    const text = Buffer.concat(chunks).toString("utf-8");
    try {
      return JSON.parse(text);
    } catch {
      throw new JwksError(`response from ${url} is not valid JSON`);
    }
  }
}
