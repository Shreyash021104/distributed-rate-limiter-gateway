import { watchFile, unwatchFile, type Stats } from "node:fs";
import {
  ConfigError,
  configVersion,
  loadConfigFile,
  type ConfigDefaults,
  type GatewayConfig,
  type RouteConfig,
} from "./config.js";
import { configReloadsTotal } from "./metrics.js";

// Live config reload. Changing a limit, adding a route, moving a customer to
// a bigger tier or revoking a key used to need a restart of every replica.
// Now the file is re-read on SIGHUP (and, if enabled, whenever it changes on
// disk), validated with exactly the same rules as at boot, and swapped in
// only if it is valid. An invalid file never takes effect: the gateway keeps
// enforcing the last good policy, logs every problem, and counts the
// rejection so it can be alerted on. A typo in a hot reload must not be
// worse than a typo at boot, and at boot it already refuses to start.
//
// Rate-limit counters live in Redis under keys made of route id, tier and
// client, none of which a reload changes for an unchanged route. So a reload
// never hands anyone a fresh budget: a client halfway through its window
// stays halfway through it, now measured against the new limit.

export type ReloadTrigger = "signal" | "watch" | "manual";

export type ReloadResult =
  | { result: "applied"; version: string; previousVersion: string; changes: string[]; warnings: string[] }
  | { result: "unchanged"; version: string }
  | { result: "rejected"; error: string; keptVersion: string };

export interface ConfigReloaderOptions {
  path: string;
  defaults: ConfigDefaults;
  /** Reads what is live now. */
  current: () => GatewayConfig;
  /** Publishes a validated config. */
  apply: (config: GatewayConfig) => void;
  log?: (line: string) => void;
  logError?: (line: string) => void;
}

export interface ConfigReloader {
  reload(trigger: ReloadTrigger): ReloadResult;
  /** Poll the file and reload when its mtime or size changes. */
  watch(intervalMs: number): void;
  stop(): void;
}

function describeRoute(r: RouteConfig): string {
  const tiers = Object.entries(r.tiers)
    .map(([name, t]) => `${name}=${t.limit}/${t.windowSeconds}s`)
    .join(",");
  return (
    `${r.path} ${r.algorithm} ${r.limit}/${r.windowSeconds}s fail-${r.failMode} ${r.mode}` +
    `${r.requireApiKey ? " key-required" : ""}${tiers ? ` tiers:${tiers}` : ""}` +
    `${limitByLabel(r)} -> ${r.upstream}`
  );
}

function limitByLabel(r: RouteConfig): string {
  const req = r.requireIdentity ? "!" : "";
  switch (r.limitBy.type) {
    case "auto":
      return "";
    case "ip":
      return " by:ip";
    case "header":
      return ` by:header:${r.limitBy.header}${req}`;
    case "jwt":
      return ` by:jwt:${r.limitBy.claim}${req}`;
  }
}

/**
 * Human-readable list of what a reload changes, for the log line an operator
 * reads to confirm the edit did what they meant. Key hashes are compared but
 * never printed.
 */
export function diffConfigs(before: GatewayConfig, after: GatewayConfig): string[] {
  const changes: string[] = [];
  const old = new Map(before.routes.map((r) => [r.id, r]));
  const neu = new Map(after.routes.map((r) => [r.id, r]));
  for (const [id, route] of neu) {
    const prev = old.get(id);
    if (!prev) changes.push(`+ route ${id}: ${describeRoute(route)}`);
    else if (describeRoute(prev) !== describeRoute(route) || prev.stripPrefix !== route.stripPrefix) {
      changes.push(`~ route ${id}: ${describeRoute(prev)}  =>  ${describeRoute(route)}`);
    }
  }
  for (const id of old.keys()) if (!neu.has(id)) changes.push(`- route ${id}`);

  const oldKeys = new Map(before.apiKeys.map((k) => [k.sha256, k]));
  const newKeys = new Map(after.apiKeys.map((k) => [k.sha256, k]));
  let added = 0;
  let removed = 0;
  let retiered = 0;
  for (const [sha, key] of newKeys) {
    const prev = oldKeys.get(sha);
    if (!prev) added++;
    else if (prev.tier !== key.tier) retiered++;
  }
  for (const sha of oldKeys.keys()) if (!newKeys.has(sha)) removed++;
  if (added || removed || retiered) {
    changes.push(`~ api keys: ${added} added, ${removed} removed, ${retiered} moved to another tier`);
  }
  // Settings are printed (they are not secret); the HMAC secret is never part
  // of the summary, and keys appear only as short fingerprints.
  const jwtBefore = JSON.stringify(before.jwt?.summary ?? null);
  const jwtAfter = JSON.stringify(after.jwt?.summary ?? null);
  if (jwtBefore !== jwtAfter) changes.push(`~ jwt: ${jwtBefore}  =>  ${jwtAfter}`);
  return changes;
}

export function createConfigReloader(options: ConfigReloaderOptions): ConfigReloader {
  const log = options.log ?? ((line: string) => console.log(line));
  const logError = options.logError ?? ((line: string) => console.error(line));
  let watching = false;

  const reload = (trigger: ReloadTrigger): ReloadResult => {
    const before = options.current();
    const previousVersion = configVersion(before);
    let next: GatewayConfig;
    try {
      next = loadConfigFile(options.path, options.defaults);
    } catch (err) {
      const message = err instanceof ConfigError ? err.message : `unexpected error: ${(err as Error).message}`;
      configReloadsTotal.inc({ result: "rejected", trigger });
      logError(`[config] reload (${trigger}) rejected, still enforcing ${previousVersion}:\n${message}`);
      return { result: "rejected", error: message, keptVersion: previousVersion };
    }

    const version = configVersion(next);
    if (version === previousVersion) {
      configReloadsTotal.inc({ result: "unchanged", trigger });
      log(`[config] reload (${trigger}): no policy change (version ${version})`);
      return { result: "unchanged", version };
    }

    try {
      options.apply(next);
    } catch (err) {
      const message = `could not build the new route table: ${(err as Error).message}`;
      configReloadsTotal.inc({ result: "rejected", trigger });
      logError(`[config] reload (${trigger}) rejected, still enforcing ${previousVersion}: ${message}`);
      return { result: "rejected", error: message, keptVersion: previousVersion };
    }

    const changes = diffConfigs(before, next);
    configReloadsTotal.inc({ result: "applied", trigger });
    log(
      `[config] reload (${trigger}) applied: ${previousVersion} -> ${version}` +
        (changes.length ? `\n${changes.map((c) => `  ${c}`).join("\n")}` : "")
    );
    for (const w of next.warnings) logError(`[config] warning: ${w}`);
    return { result: "applied", version, previousVersion, changes, warnings: next.warnings };
  };

  const onChange = (curr: Stats, prev: Stats) => {
    // watchFile also fires on atime-only changes and reports a zeroed Stats
    // while the file is briefly missing (an editor's write-rename). Only a
    // real content change on a file that exists is worth a reload.
    if (curr.nlink === 0 && curr.mtimeMs === 0) return;
    if (curr.mtimeMs === prev.mtimeMs && curr.size === prev.size) return;
    reload("watch");
  };

  return {
    reload,
    watch(intervalMs: number) {
      if (watching) return;
      watching = true;
      // Polling rather than fs.watch on purpose: fs.watch on a single file
      // loses track of it after an editor's save-by-rename, and does not see
      // changes to bind mounts and network filesystems on several platforms.
      // One stat() every couple of seconds costs nothing.
      watchFile(options.path, { interval: intervalMs, persistent: false }, onChange);
    },
    stop() {
      if (!watching) return;
      watching = false;
      unwatchFile(options.path, onChange);
    },
  };
}
