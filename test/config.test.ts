// Tests for route-policy config validation. Pure: no Redis, no sockets.
// The contract under test is that a bad config stops the gateway at boot
// with a message naming the route and field, instead of quietly becoming a
// limit of NaN, a tier nobody is in, or a route that never receives traffic.

import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { ConfigError, demoConfig, loadConfigFile, parseConfig } from "../src/config.js";
import { ApiKeyIndex, hashApiKey } from "../src/policy.js";
import { closeRedis } from "../src/redis.js";

// policy.ts pulls in the limiters, which import the app's Redis singleton;
// close it so the test process can exit.
after(closeRedis);

const defaults = { upstream: "http://localhost:9000", limit: 20, windowSeconds: 10 };

function problemsOf(raw: unknown): string {
  try {
    parseConfig(raw, defaults);
  } catch (err) {
    assert.ok(err instanceof ConfigError, `expected ConfigError, got ${err}`);
    return (err as Error).message;
  }
  assert.fail("expected the config to be rejected");
}

describe("config defaults", () => {
  it("fills unspecified route fields from file defaults, then from env defaults", () => {
    const config = parseConfig(
      { defaults: { algorithm: "token-bucket", limit: 7 }, routes: [{ path: "/api/orders/" }] },
      defaults
    );
    const [route] = config.routes;
    assert.equal(route.id, "api-orders", "id is derived from the path when not given");
    assert.equal(route.path, "/api/orders", "a trailing slash is normalised away");
    assert.equal(route.algorithm, "token-bucket");
    assert.equal(route.limit, 7);
    assert.equal(route.windowSeconds, 10, "falls back to RATE_WINDOW_SECONDS");
    assert.equal(route.upstream, "http://localhost:9000", "falls back to UPSTREAM_URL");
    assert.equal(route.failMode, "open");
    assert.equal(route.requireApiKey, false);
    assert.equal(route.stripPrefix, true);
  });

  it("keeps the built-in demo routes identical to the original gateway", () => {
    const config = demoConfig(defaults);
    assert.deepEqual(
      config.routes.map((r) => [r.path, r.algorithm, r.limit, r.windowSeconds, r.failMode]),
      [
        ["/api/tb", "token-bucket", 20, 10, "open"],
        ["/api/sw", "sliding-window", 20, 10, "open"],
        ["/api/fw", "fixed-window", 20, 10, "open"],
      ]
    );
  });

  it("accepts the shipped example config", () => {
    const file = path.join(import.meta.dirname, "..", "gateway.config.example.json");
    const config = loadConfigFile(file, defaults, { GATEWAY_JWT_SECRET: "x".repeat(32) });
    assert.equal(config.routes.length, 8);
    assert.deepEqual(config.routes.find((r) => r.id === "me")?.limitBy, { type: "jwt", claim: "sub" });
    assert.equal(config.routes.find((r) => r.id === "export")?.mode, "shadow");
    assert.deepEqual(config.warnings, [], "the example config should boot without warnings");
    const search = config.routes.find((r) => r.id === "search");
    assert.deepEqual(search?.tiers.pro, { limit: 100, windowSeconds: 60 });
    assert.equal(config.routes.find((r) => r.id === "login")?.failMode, "closed");
  });
});

describe("config validation", () => {
  it("reports every problem at once, naming route and field", () => {
    const message = problemsOf({
      routes: [
        { path: "/a", limit: 0 },
        { path: "/b", algorithm: "leaky-bucket", failMode: "maybe" },
        { path: "/c", windowSeconds: "10" },
      ],
    });
    assert.match(message, /routes\[0\]\.limit must be a positive integer/);
    assert.match(message, /routes\[1\]\.algorithm must be one of/);
    assert.match(message, /routes\[1\]\.failMode must be one of open, closed/);
    assert.match(message, /routes\[2\]\.windowSeconds must be a positive integer, got "10"/);
  });

  it("rejects wildcard and parameter paths, which would not mean what they look like", () => {
    assert.match(problemsOf({ routes: [{ path: "/users/:id" }] }), /literal prefix/);
    assert.match(problemsOf({ routes: [{ path: "/files/*" }] }), /literal prefix/);
    assert.match(problemsOf({ routes: [{ path: "api" }] }), /literal prefix/);
  });

  it("refuses routes under the gateway's own endpoints", () => {
    assert.match(problemsOf({ routes: [{ path: "/metrics/internal" }] }), /reserved/);
    assert.match(problemsOf({ routes: [{ path: "/health" }] }), /reserved/);
  });

  it("refuses duplicate paths and ids", () => {
    assert.match(problemsOf({ routes: [{ path: "/a" }, { path: "/a/" }] }), /already used/);
    assert.match(problemsOf({ routes: [{ id: "x", path: "/a" }, { id: "x", path: "/b" }] }), /id "x" is already used/);
  });

  it("catches unknown fields, so a typo like 'limt' is not silently ignored", () => {
    assert.match(problemsOf({ routes: [{ path: "/a", limt: 5 }] }), /unknown field "limt"/);
  });

  it("refuses plaintext API keys in config", () => {
    const message = problemsOf({
      routes: [{ path: "/a" }],
      apiKeys: [{ name: "acme", key: "sk_live_123", tier: "pro" }],
    });
    assert.match(message, /plaintext key/);
    assert.match(message, /npm run hash-key/);
  });

  it("refuses a route tier that no API key belongs to (paid users silently on the free limit)", () => {
    const message = problemsOf({
      routes: [{ path: "/a", tiers: { Pro: { limit: 100 } } }],
      apiKeys: [{ name: "acme", sha256: hashApiKey("k"), tier: "pro" }],
    });
    assert.match(message, /tiers\.Pro is not the tier of any entry in apiKeys/);
  });

  it("refuses non-http upstreams", () => {
    assert.match(problemsOf({ routes: [{ path: "/a", upstream: "file:///etc/passwd" }] }), /http or https/);
  });
});

describe("API key index", () => {
  it("finds a key's tier by hash and never by plaintext", () => {
    const index = new ApiKeyIndex([{ name: "acme", sha256: hashApiKey("sk_acme"), tier: "pro" }]);
    assert.equal(index.tierFor("sk_acme"), "pro");
    assert.equal(index.tierFor(hashApiKey("sk_acme")), undefined, "the stored hash is not itself a valid key");
    assert.equal(index.tierFor("sk_other"), undefined);
    assert.equal(index.tierFor(undefined), undefined);
  });
});

describe("shadow mode config", () => {
  it("defaults every route to enforce", () => {
    const config = parseConfig({ routes: [{ path: "/api" }] }, defaults);
    assert.equal(config.routes[0].mode, "enforce");
  });

  it("accepts mode per route and as a file default", () => {
    const config = parseConfig(
      { defaults: { mode: "shadow" }, routes: [{ path: "/a" }, { path: "/b", mode: "enforce" }] },
      defaults
    );
    assert.deepEqual(
      config.routes.map((r) => r.mode),
      ["shadow", "enforce"]
    );
  });

  it("rejects an unknown mode, naming the route", () => {
    assert.match(problemsOf({ routes: [{ path: "/a", mode: "dry-run" }] }), /routes\[0\]\.mode must be one of enforce, shadow/);
  });

  it("warns (not fails) when failMode closed is set on a shadow route, since it cannot apply", () => {
    const config = parseConfig({ routes: [{ id: "login", path: "/login", mode: "shadow", failMode: "closed" }] }, defaults);
    assert.equal(config.warnings.length, 1);
    assert.match(config.warnings[0], /route "login": failMode "closed" has no effect while mode is "shadow"/);
  });
});

describe("sliding-window memory warnings", () => {
  it("warns with a measured estimate when a sliding-window limit is large", () => {
    const config = parseConfig({ routes: [{ id: "bulk", path: "/bulk", algorithm: "sliding-window", limit: 5000 }] }, defaults);
    assert.equal(config.warnings.length, 1);
    // 5000 requests * 145 bytes = 725,000 bytes, about 708 KB per client.
    assert.match(config.warnings[0], /route "bulk": sliding-window with limit 5000 can use about 708 KB/);
    assert.match(config.warnings[0], /token-bucket/);
  });

  it("warns about a large tier limit even when the route's own limit is small", () => {
    const config = parseConfig(
      {
        routes: [{ id: "s", path: "/s", algorithm: "sliding-window", limit: 10, tiers: { partner: { limit: 2000 } } }],
        apiKeys: [{ sha256: hashApiKey("k"), tier: "partner" }],
      },
      defaults
    );
    assert.equal(config.warnings.length, 1);
    assert.match(config.warnings[0], /tier "partner"/);
  });

  it("does not warn for token-bucket or fixed-window at any limit, or sliding-window at 1000", () => {
    const config = parseConfig(
      {
        routes: [
          { path: "/tb", algorithm: "token-bucket", limit: 100000 },
          { path: "/fw", algorithm: "fixed-window", limit: 100000 },
          { path: "/sw", algorithm: "sliding-window", limit: 1000 },
        ],
      },
      defaults
    );
    assert.deepEqual(config.warnings, []);
  });
});

describe("config version", () => {
  it("is stable for the same policy and ignores comments and source", async () => {
    const { configVersion } = await import("../src/config.js");
    const a = parseConfig({ _comment: "one", routes: [{ path: "/a", limit: 5 }] }, defaults, "a.json");
    const b = parseConfig({ _comment: "two", routes: [{ path: "/a", limit: 5 }] }, defaults, "b.json");
    const c = parseConfig({ routes: [{ path: "/a", limit: 6 }] }, defaults);
    assert.equal(configVersion(a), configVersion(b));
    assert.notEqual(configVersion(a), configVersion(c));
    assert.match(configVersion(a), /^[0-9a-f]{12}$/);
  });
});
