// Unit tests for the three limiters, driven against a real Redis rather than
// a mock. Mocking Redis here would test nothing that matters: the entire
// correctness argument of this project lives inside Lua scripts that Redis
// executes, so a fake client would be asserting against a reimplementation
// of the very thing under test.
//
// Requires Redis on REDIS_URL (defaults to localhost:6379) — the same
// dependency the app itself has.

import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Redis } from "ioredis";
import { TokenBucketLimiter } from "../src/limiters/tokenBucket.js";
import { SlidingWindowLimiter } from "../src/limiters/slidingWindow.js";
import { FixedWindowLimiter } from "../src/limiters/fixedWindow.js";
import type { InspectableLimiter, Limiter } from "../src/limiters/types.js";
import { closeRedis } from "../src/redis.js";

// A client of its own, separate from the app's singleton, which doubles as a
// regression test: these limiters used to register their Lua scripts against
// the module-level singleton at import time, so the injected-client
// constructor parameter silently produced a "client.tokenBucket is not a
// function" crash for any other connection. If that regresses, every test
// below fails at construction.
const client = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  maxRetriesPerRequest: 1,
});

after(async () => {
  await client.quit();
  await closeRedis();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let counter = 0;
const uniqueKey = (prefix: string) => `test:${prefix}:${process.pid}:${Date.now()}:${counter++}`;

describe("token bucket", () => {
  const limit = 5;
  const limiter = new TokenBucketLimiter(
    { capacity: limit, refillRatePerSecond: limit },
    client
  );

  it("allows exactly `capacity` requests before rejecting", async () => {
    const key = uniqueKey("tb-capacity");
    for (let i = 0; i < limit; i++) {
      const result = await limiter.check(key);
      assert.equal(result.allowed, true, `request ${i + 1} should be allowed`);
      assert.equal(result.limit, limit);
    }
    const rejected = await limiter.check(key);
    assert.equal(rejected.allowed, false);
    assert.ok(rejected.retryAfterMs > 0, "a rejected request should say when to retry");
  });

  it("refills over time rather than resetting all at once", async () => {
    const key = uniqueKey("tb-refill");
    for (let i = 0; i < limit; i++) await limiter.check(key);
    assert.equal((await limiter.check(key)).allowed, false);

    // At `limit` tokens per second, ~300ms buys back roughly 1.5 tokens: one
    // request should get through, and the bucket should still be far from
    // full. That partial recovery is the property that distinguishes a token
    // bucket from a window that resets wholesale.
    await sleep(300);
    const afterRefill = await limiter.check(key);
    assert.equal(afterRefill.allowed, true);
    assert.ok(
      afterRefill.remaining < limit - 1,
      `expected a partially refilled bucket, got ${afterRefill.remaining} of ${limit}`
    );
  });

  it("reports resetMs as time to a full bucket, not time to one token", async () => {
    const key = uniqueKey("tb-reset");
    const first = await limiter.check(key);
    assert.ok(first.resetMs > 0, "a bucket missing a token has not fully reset");
    assert.ok(
      first.resetMs >= first.retryAfterMs,
      "refilling the whole bucket cannot take less time than earning one token back"
    );
  });
});

describe("sliding window log", () => {
  const limit = 5;
  const windowMs = 2000;
  const limiter = new SlidingWindowLimiter({ limit, windowMs }, client);

  it("allows exactly `limit` requests in the window", async () => {
    const key = uniqueKey("sw-limit");
    for (let i = 0; i < limit; i++) {
      assert.equal((await limiter.check(key)).allowed, true, `request ${i + 1}`);
    }
    assert.equal((await limiter.check(key)).allowed, false);
  });

  it("reports retryAfterMs from the oldest entry, not the full window", async () => {
    const key = uniqueKey("sw-retry");
    for (let i = 0; i < limit; i++) await limiter.check(key);
    // Half the window has passed, so the oldest entry ages out in roughly the
    // remaining half. Returning the full window here (the shortcut this used
    // to take) would tell the client to wait twice as long as it needs to.
    await sleep(windowMs / 2);
    const rejected = await limiter.check(key);
    assert.equal(rejected.allowed, false);
    assert.ok(
      rejected.retryAfterMs > 0 && rejected.retryAfterMs < windowMs * 0.75,
      `expected retryAfterMs well under the full ${windowMs}ms window, got ${rejected.retryAfterMs}`
    );
  });

  it("frees a slot once the oldest request ages out", async () => {
    const key = uniqueKey("sw-expiry");
    for (let i = 0; i < limit; i++) await limiter.check(key);
    assert.equal((await limiter.check(key)).allowed, false);
    await sleep(windowMs + 100);
    assert.equal((await limiter.check(key)).allowed, true);
  });
});

describe("fixed window counter", () => {
  const limit = 5;
  const windowSeconds = 1;
  const limiter = new FixedWindowLimiter({ limit, windowSeconds }, client);

  it("allows exactly `limit` requests in the window", async () => {
    const key = uniqueKey("fw-limit");
    for (let i = 0; i < limit; i++) {
      assert.equal((await limiter.check(key)).allowed, true, `request ${i + 1}`);
    }
    assert.equal((await limiter.check(key)).allowed, false);
  });

  it("reports resetMs as time to the window boundary, not the key's TTL", async () => {
    const key = uniqueKey("fw-reset");
    const result = await limiter.check(key);
    // The TTL is set when the window's first request creates the key, so it
    // runs a full window from *then* and overshoots the boundary that
    // actually resets the counter. resetMs must track the boundary.
    assert.ok(
      result.resetMs > 0 && result.resetMs <= windowSeconds * 1000,
      `resetMs ${result.resetMs} should be within one ${windowSeconds}s window`
    );
  });
});

describe("atomicity under concurrency", () => {
  // The point of doing the check-and-increment inside a Lua script is that
  // concurrent callers cannot interleave a read with someone else's write. A
  // read-decide-write implementation passes every sequential test above and
  // fails this one, because a burst of simultaneous requests all read the
  // same pre-increment count and all decide they're under the limit.
  const limit = 10;
  const burst = limit * 5;

  const cases: Array<[string, Limiter]> = [
    ["token bucket", new TokenBucketLimiter({ capacity: limit, refillRatePerSecond: 0.001 }, client)],
    ["sliding window", new SlidingWindowLimiter({ limit, windowMs: 60_000 }, client)],
    ["fixed window", new FixedWindowLimiter({ limit, windowSeconds: 60 }, client)],
  ];

  for (const [name, limiter] of cases) {
    it(`${name} allows exactly ${limit} of ${burst} simultaneous requests`, async () => {
      const key = uniqueKey(`atomic-${name.replace(/\s/g, "-")}`);
      const results = await Promise.all(
        Array.from({ length: burst }, () => limiter.check(key))
      );
      const allowed = results.filter((r) => r.allowed).length;
      assert.equal(
        allowed,
        limit,
        `${allowed} of ${burst} concurrent requests were allowed against a limit of ${limit} — ` +
          `over-allowing here means the check and the increment are not happening atomically`
      );
    });
  }
});

describe("key isolation", () => {
  it("does not let one client's traffic exhaust another's budget", async () => {
    const limit = 3;
    const limiter = new FixedWindowLimiter({ limit, windowSeconds: 60 }, client);
    const noisy = uniqueKey("isolation-noisy");
    const quiet = uniqueKey("isolation-quiet");

    for (let i = 0; i < limit + 5; i++) await limiter.check(noisy);
    assert.equal((await limiter.check(noisy)).allowed, false);

    const other = await limiter.check(quiet);
    assert.equal(other.allowed, true);
    assert.equal(other.remaining, limit - 1);
  });
});

describe("clock skew between gateway instances", () => {
  // `now` is each instance's own Date.now(). Behind a load balancer those
  // clocks differ, so a request can arrive carrying a timestamp earlier than
  // the one already stored. The script must never write that rewound value
  // back, or the next request measures elapsed time from the wrong point and
  // refills tokens nobody earned.
  it("does not invent tokens when a request carries a stale timestamp", async () => {
    const key = uniqueKey("skew");
    const capacity = 10;
    const now = Date.now();
    const spend = (at: number) =>
      client.tokenBucket(`tb:${key}`, String(capacity), "1", String(at), "1");

    await spend(now); // instance A
    await spend(now - 2000); // instance B, two seconds behind
    const [, tokens] = await spend(now + 100); // instance A again, 100ms later

    // Three tokens spent, ~0.1s of real refill earned: ~7.1 remain. Before the
    // timestamp was clamped forward this returned 9 — two tokens conjured out
    // of the skew, and it compounds on every alternation between instances.
    assert.ok(
      Number(tokens) < capacity - 2.5,
      `bucket held ${tokens} tokens after spending 3 in ~100ms; ` +
        `a rewound timestamp is refilling tokens that were never earned`
    );
  });

  it("still refills normally when time moves forward", async () => {
    const key = uniqueKey("skew-forward");
    const capacity = 10;
    const now = Date.now();
    const spend = (at: number) =>
      client.tokenBucket(`tb:${key}`, String(capacity), "10", String(at), "1");

    await spend(now);
    const [, tokens] = await spend(now + 500); // half a second at 10 tokens/s

    // 9 after the first spend, +5 refilled, capped at capacity, then -1.
    assert.equal(Number(tokens), capacity - 1);
  });
});

describe("inspection (admin console): peek, reset, scan", () => {
  const limiters: InspectableLimiter[] = [
    new TokenBucketLimiter({ capacity: 3, refillRatePerSecond: 0.01 }, client),
    new SlidingWindowLimiter({ limit: 3, windowMs: 60_000 }, client),
    new FixedWindowLimiter({ limit: 3, windowSeconds: 600 }, client),
  ];

  for (const limiter of limiters) {
    describe(limiter.algorithm, () => {
      it("reports a full, untracked budget for a client Redis has never seen", async () => {
        const [snap] = await limiter.peekMany([uniqueKey(`peek-new-${limiter.algorithm}`)]);
        assert.deepEqual(snap, { limit: 3, remaining: 3, retryAfterMs: 0, resetMs: 0, tracked: false });
      });

      it("reads the same remaining budget a request would see, and peeking spends nothing", async () => {
        const key = uniqueKey(`peek-${limiter.algorithm}`);
        await limiter.check(key);
        await limiter.check(key);
        for (let i = 0; i < 5; i++) {
          const [snap] = await limiter.peekMany([key]);
          assert.equal(snap!.remaining, 1, "peek must not consume");
          assert.equal(snap!.tracked, true);
          assert.ok(snap!.resetMs > 0);
          assert.equal(snap!.retryAfterMs, 0);
        }
        assert.equal((await limiter.check(key)).allowed, true, "the last unit is still there after peeking");
        const [empty] = await limiter.peekMany([key]);
        assert.equal(empty!.remaining, 0);
        assert.ok(empty!.retryAfterMs > 0, "an exhausted client has a retry time");
        assert.equal((await limiter.check(key)).allowed, false);
      });

      it("reset gives the client a full budget at once", async () => {
        const key = uniqueKey(`reset-${limiter.algorithm}`);
        for (let i = 0; i < 4; i++) await limiter.check(key);
        assert.equal((await limiter.check(key)).allowed, false);
        assert.equal(await limiter.reset(key), 1);
        const [snap] = await limiter.peekMany([key]);
        assert.equal(snap!.remaining, 3);
        for (let i = 0; i < 3; i++) assert.equal((await limiter.check(key)).allowed, true);
      });

      it("scan finds live keys under a prefix and maps them back to the logical key", async () => {
        const prefix = uniqueKey(`scan-${limiter.algorithm}`) + ":";
        await limiter.check(`${prefix}a`);
        await limiter.check(`${prefix}b`);
        await limiter.check(`${prefix.slice(0, -1)}x:c`); // a different prefix that shares a stem
        const found = await limiter.scan(prefix, 100);
        const logical = found.keys.map((k) => limiter.logicalKey(k)).sort();
        assert.deepEqual(logical, [`${prefix}a`, `${prefix}b`]);
        assert.equal(found.truncated, false);
        const capped = await limiter.scan(prefix, 1);
        assert.equal(capped.keys.length, 1);
        assert.equal(capped.truncated, true);
      });
    });
  }

  it("fixed window: a counter from an earlier window is not live state", () => {
    const limiter = limiters[2]!;
    assert.equal(limiter.logicalKey("fw:route:default:ip:1.2.3.4:1"), undefined);
    const bucket = Math.floor(Date.now() / 600_000);
    assert.equal(limiter.logicalKey(`fw:route:default:ip:::1:${bucket}`), "route:default:ip:::1");
  });

  it("escapes glob characters so a prefix is matched literally", () => {
    assert.equal(limiters[0]!.scanPattern("a*b?[c]"), "tb:a\\*b\\?\\[c\\]*");
  });
});
