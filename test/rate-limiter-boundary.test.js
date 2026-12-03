// 边界：入站限流的窗口边界。用假时钟（替换 Date.now），不睡眠。
import assert from "node:assert/strict";
import test from "node:test";
import { createRateLimiter } from "../rate-limiter.js";

function withClock(start, fn) {
  const realNow = Date.now;
  let now = start;
  Date.now = () => now;
  try {
    return fn({ advance: (ms) => { now += ms; }, set: (ms) => { now = ms; } });
  } finally {
    Date.now = realNow;
  }
}

test("allows exactly maxRequests inside the window, then blocks", () => {
  withClock(1_000_000, ({ advance }) => {
    const limiter = createRateLimiter({ maxRequests: 3, windowMs: 1000 });
    assert.equal(limiter.isAllowed("u"), true);
    advance(10);
    assert.equal(limiter.isAllowed("u"), true);
    advance(10);
    assert.equal(limiter.isAllowed("u"), true);
    assert.equal(limiter.remaining("u"), 0);
    assert.equal(limiter.isAllowed("u"), false);
    assert.equal(limiter.isAllowed("u"), false);
    // 被拒的请求不计入窗口
    assert.equal(limiter.stats("u").used, 3);
  });
});

test("window edge: the oldest hit still counts at exactly windowMs and frees one ms later", () => {
  withClock(5_000, ({ advance }) => {
    const limiter = createRateLimiter({ maxRequests: 2, windowMs: 1000 });
    assert.equal(limiter.isAllowed("u"), true); // t=5000
    advance(500);
    assert.equal(limiter.isAllowed("u"), true); // t=5500
    advance(500);                               // t=6000：第一次恰好 windowMs 前
    assert.equal(limiter.isAllowed("u"), false);
    assert.equal(limiter.retryAfterMs("u"), 0);
    advance(1);                                 // t=6001：第一次过期
    assert.equal(limiter.isAllowed("u"), true);
    assert.equal(limiter.isAllowed("u"), false);
    assert.equal(limiter.retryAfterMs("u"), 499);
  });
});

test("retryAfterMs is 0 while under the limit and counts down to the oldest expiry when blocked", () => {
  withClock(0, ({ advance }) => {
    const limiter = createRateLimiter({ maxRequests: 1, windowMs: 60_000 });
    assert.equal(limiter.retryAfterMs("u"), 0);
    limiter.isAllowed("u");
    assert.equal(limiter.retryAfterMs("u"), 60_000);
    advance(59_000);
    assert.equal(limiter.retryAfterMs("u"), 1_000);
    // bridge 用 Math.ceil(ms/1000) 提示用户，至少要是正整数秒
    assert.ok(Math.ceil(limiter.retryAfterMs("u") / 1000) >= 1);
  });
});

test("one chat's flood does not throttle another chat; reset clears only that chat", () => {
  withClock(0, () => {
    const limiter = createRateLimiter({ maxRequests: 2, windowMs: 1000 });
    for (let i = 0; i < 50; i++) limiter.isAllowed("flooder");
    assert.equal(limiter.isAllowed("flooder"), false);
    assert.equal(limiter.isAllowed("quiet"), true);
    assert.equal(limiter.remaining("quiet"), 1);
    limiter.reset("flooder");
    assert.equal(limiter.isAllowed("flooder"), true);
    assert.equal(limiter.remaining("quiet"), 1);
  });
});

test("expired windows are dropped so idle chats do not accumulate state", () => {
  withClock(0, ({ advance }) => {
    const limiter = createRateLimiter({ maxRequests: 5, windowMs: 100 });
    for (let i = 0; i < 5; i++) limiter.isAllowed("u");
    advance(101);
    assert.deepEqual(limiter.stats("u"), { used: 0, max: 5, windowMs: 100 });
    assert.equal(limiter.remaining("u"), 5);
  });
});

test("a clock that jumps backwards does not unlock a blocked chat", () => {
  withClock(10_000, ({ set }) => {
    const limiter = createRateLimiter({ maxRequests: 1, windowMs: 1000 });
    assert.equal(limiter.isAllowed("u"), true);
    set(9_000);
    assert.equal(limiter.isAllowed("u"), false);
  });
});

// PR #14 疑似 bug 第 12 条：限流参数写错（非数字、0、负数）时要在启动前报错，而不是变成 NaN 让 chat 永久被限。
test("createRateLimiter rejects NaN, zero, negative, or non-integer settings instead of locking chats forever", () => {
  for (const bad of [NaN, 0, -1, Infinity, 1.5, "10", null]) {
    assert.throws(() => createRateLimiter({ maxRequests: bad, windowMs: 1000 }), /maxRequests/, `maxRequests=${String(bad)}`);
    assert.throws(() => createRateLimiter({ maxRequests: 3, windowMs: bad }), /windowMs/, `windowMs=${String(bad)}`);
  }
  // 不传就用默认值
  assert.deepEqual(createRateLimiter().stats("u"), { used: 0, max: 10, windowMs: 60000 });
});

test("a typo in rateLimitWindowMs no longer leaves a chat blocked forever with a 'NaNs' hint", () => {
  withClock(1_000_000, ({ advance }) => {
    let limiter;
    try {
      limiter = createRateLimiter({ maxRequests: 2, windowMs: Number("60s") });
    } catch {
      return; // 修好后：启动时就报错，走不到这里
    }
    limiter.isAllowed("u");
    limiter.isAllowed("u");
    advance(24 * 3600 * 1000);
    assert.equal(limiter.isAllowed("u"), true, `still blocked a day later; hint would say ${Math.ceil(limiter.retryAfterMs("u") / 1000)}s`);
  });
});
