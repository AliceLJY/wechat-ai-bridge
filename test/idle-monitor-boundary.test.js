// 边界：卡死检测与闲置轮转。用很短的真实计时器，结束时 destroy() 清掉所有计时器。
import assert from "node:assert/strict";
import test from "node:test";
import { createIdleMonitor } from "../idle-monitor.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function quietly(fn) {
  return async () => {
    const realWarn = console.warn;
    const realError = console.error;
    console.warn = () => {};
    console.error = () => {};
    try { await fn(); } finally { console.warn = realWarn; console.error = realError; }
  };
}

test("a turn with no heartbeat triggers onTimeout once for that chat only", quietly(async () => {
  const fired = [];
  const monitor = createIdleMonitor({ idleTimeoutMs: 30, onTimeout: async (chatId) => { fired.push(chatId); } });
  try {
    monitor.startProcessing(1);
    monitor.startProcessing(2);
    monitor.stopProcessing(2);
    await sleep(150);
    assert.deepEqual(fired, [1]);
  } finally {
    monitor.destroy();
  }
}));

test("heartbeats keep a long turn alive; stopping clears the timer so nothing fires late", quietly(async () => {
  const fired = [];
  const monitor = createIdleMonitor({ idleTimeoutMs: 150, onTimeout: async (chatId) => { fired.push(chatId); } });
  try {
    monitor.startProcessing(1);
    // 总时长远超 idleTimeoutMs，但每次心跳间隔都远小于它
    for (let i = 0; i < 8; i++) {
      await sleep(40);
      monitor.heartbeat(1);
    }
    assert.deepEqual(fired, []);
    monitor.stopProcessing(1);
    assert.equal(monitor.isProcessing(1), false);
    await sleep(250);
    assert.deepEqual(fired, [], "a finished turn must not be aborted afterwards");
  } finally {
    monitor.destroy();
  }
}));

test("restarting a turn replaces the old timer instead of stacking a second one", quietly(async () => {
  let fired = 0;
  const monitor = createIdleMonitor({ idleTimeoutMs: 30, onTimeout: async () => { fired++; } });
  try {
    monitor.startProcessing(1);
    monitor.startProcessing(1);
    monitor.startProcessing(1);
    await sleep(150);
    assert.equal(fired, 1);
  } finally {
    monitor.destroy();
  }
}));

test("a throwing onTimeout is contained (no unhandled rejection) and state stays queryable", quietly(async () => {
  const monitor = createIdleMonitor({ idleTimeoutMs: 10, onTimeout: async () => { throw new Error("abort failed"); } });
  try {
    monitor.startProcessing(1);
    await sleep(40);
    assert.equal(monitor.isProcessing(1), true, "monitor reports, it does not silently flip state");
    monitor.stopProcessing(1);
    assert.equal(monitor.isProcessing(1), false);
  } finally {
    monitor.destroy();
  }
}));

test("heartbeat/stop for an unknown chat are no-ops and create no state", () => {
  const monitor = createIdleMonitor({ idleTimeoutMs: 10 });
  try {
    monitor.heartbeat(42);
    monitor.stopProcessing(42);
    assert.equal(monitor.isProcessing(42), false);
    assert.equal(monitor.getIdleMs(42), 0);
    assert.equal(monitor.statusInfo().activeSessions, 0);
  } finally {
    monitor.destroy();
  }
});

test("idle rotation: disabled by default, never while processing, only after resetOnIdleMs of silence", async () => {
  const off = createIdleMonitor({ idleTimeoutMs: 0 });
  off.touch(1);
  await sleep(20);
  assert.equal(off.shouldAutoReset(1), false);
  off.destroy();

  const monitor = createIdleMonitor({ idleTimeoutMs: 0, resetOnIdleMs: 60 });
  try {
    assert.equal(monitor.shouldAutoReset(1), false, "an unseen chat has nothing to reset");
    monitor.touch(1);
    assert.equal(monitor.shouldAutoReset(1), false);
    await sleep(120);
    assert.equal(monitor.shouldAutoReset(1), true);
    monitor.startProcessing(1);
    assert.equal(monitor.shouldAutoReset(1), false, "never rotate a session mid-turn");
    monitor.stopProcessing(1);
    assert.equal(monitor.shouldAutoReset(1), false, "finishing a turn counts as activity");
    await sleep(120);
    assert.equal(monitor.shouldAutoReset(2), false, "other chats are unaffected");
    assert.equal(monitor.shouldAutoReset(1), true);
    monitor.touch(1);
    assert.equal(monitor.shouldAutoReset(1), false, "a new message clears the idle state");
  } finally {
    monitor.destroy();
  }
});

test("idleTimeoutMs: 0 disables stuck-turn detection entirely", quietly(async () => {
  let fired = 0;
  const monitor = createIdleMonitor({ idleTimeoutMs: 0, onTimeout: async () => { fired++; } });
  try {
    monitor.startProcessing(1);
    monitor.heartbeat(1);
    await sleep(30);
    assert.equal(fired, 0);
  } finally {
    monitor.destroy();
  }
}));

test("destroy() cancels pending timers and forgets every chat", quietly(async () => {
  let fired = 0;
  const monitor = createIdleMonitor({ idleTimeoutMs: 20, onTimeout: async () => { fired++; } });
  monitor.startProcessing(1);
  monitor.startProcessing(2);
  monitor.destroy();
  await sleep(50);
  assert.equal(fired, 0);
  assert.equal(monitor.statusInfo().activeSessions, 0);
}));
