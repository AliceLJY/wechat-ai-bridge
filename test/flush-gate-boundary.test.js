// 边界：消息合并闸门。空闲时攒窗口合并；处理中（例如发送在重试）又来新消息时入缓冲、满了丢弃、处理完自动续处理。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createFlushGate } from "../flush-gate.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting");
    await sleep(5);
  }
}

test("burst while idle is merged into one call, in order, answered with the latest ctx", async () => {
  const gate = createFlushGate({ batchDelayMs: 20 });
  const calls = [];
  const processFn = async (ctx, prompt) => { calls.push({ ctx, prompt }); };
  await gate.enqueue(1, { ctx: "c1", prompt: "first" }, processFn);
  await gate.enqueue(1, { ctx: "c2", prompt: "second" }, processFn);
  await gate.enqueue(1, { ctx: "c3", prompt: "third" }, processFn);
  assert.equal(calls.length, 0, "nothing runs before the batch window closes");
  assert.equal(gate.getPendingCount(1), 3);
  await waitFor(() => calls.length === 1);
  assert.equal(calls[0].ctx, "c3");
  assert.equal(calls[0].prompt, "[消息 1]\nfirst\n\n[消息 2]\nsecond\n\n[消息 3]\nthird");
  await waitFor(() => !gate.isProcessing(1));
  assert.equal(gate.getPendingCount(1), 0);
});

test("a single message is passed through verbatim (no [消息 1] wrapper)", async () => {
  const gate = createFlushGate({ batchDelayMs: 5 });
  const seen = [];
  await gate.enqueue(9, { ctx: "c", prompt: "[消息 1]\nlooks like a header" }, async (_c, p) => { seen.push(p); });
  await waitFor(() => seen.length === 1);
  assert.equal(seen[0], "[消息 1]\nlooks like a header");
});

test("messages arriving mid-processing are buffered, acknowledged, and run once processing ends", async () => {
  const acks = [];
  const gate = createFlushGate({ batchDelayMs: 5, maxBufferSize: 5, onBuffered: async (chatId, ctx) => { acks.push([chatId, ctx]); } });
  const release = deferred();
  const calls = [];
  const processFn = async (ctx, prompt) => {
    calls.push(prompt);
    if (calls.length === 1) await release.promise; // 模拟第一轮还在发送/重试
  };
  await gate.enqueue(1, { ctx: "a", prompt: "A" }, processFn);
  await waitFor(() => gate.isProcessing(1));
  await gate.enqueue(1, { ctx: "b", prompt: "B" }, processFn);
  await gate.enqueue(1, { ctx: "c", prompt: "C" }, processFn);
  assert.deepEqual(acks, [[1, "b"], [1, "c"]]);
  assert.equal(calls.length, 1, "buffered messages must not start a parallel turn");
  release.resolve();
  await waitFor(() => calls.length === 2 && !gate.isProcessing(1));
  assert.deepEqual(calls, ["A", "[消息 1]\nB\n\n[消息 2]\nC"]);
  assert.equal(gate.getPendingCount(1), 0);
});

test("when the buffer is full extra messages are dropped (bounded memory), not queued forever", async () => {
  const realWarn = console.warn;
  const warnings = [];
  console.warn = (msg) => warnings.push(String(msg));
  try {
    const gate = createFlushGate({ batchDelayMs: 5, maxBufferSize: 2 });
    const release = deferred();
    const calls = [];
    const processFn = async (_ctx, prompt) => { calls.push(prompt); if (calls.length === 1) await release.promise; };
    await gate.enqueue(1, { ctx: 0, prompt: "busy" }, processFn);
    await waitFor(() => gate.isProcessing(1));
    for (let i = 1; i <= 10; i++) await gate.enqueue(1, { ctx: i, prompt: `m${i}` }, processFn);
    assert.equal(gate.getPendingCount(1), 2);
    assert.equal(warnings.filter((w) => w.includes("buffer full")).length, 8);
    release.resolve();
    await waitFor(() => calls.length === 2 && !gate.isProcessing(1));
    assert.equal(calls[1], "[消息 1]\nm1\n\n[消息 2]\nm2");
  } finally {
    console.warn = realWarn;
  }
});

test("a failing onBuffered acknowledgement does not lose the buffered message", async () => {
  const gate = createFlushGate({ batchDelayMs: 5, onBuffered: async () => { throw new Error("send failed"); } });
  const release = deferred();
  const calls = [];
  const processFn = async (_c, p) => { calls.push(p); if (calls.length === 1) await release.promise; };
  await gate.enqueue(1, { ctx: 1, prompt: "one" }, processFn);
  await waitFor(() => gate.isProcessing(1));
  await gate.enqueue(1, { ctx: 2, prompt: "two" }, processFn);
  release.resolve();
  await waitFor(() => calls.length === 2);
  assert.equal(calls[1], "two");
});

test("chats are independent: one busy chat does not hold another", async () => {
  const gate = createFlushGate({ batchDelayMs: 5 });
  const release = deferred();
  const calls = [];
  await gate.enqueue(1, { ctx: 1, prompt: "slow" }, async (_c, p) => { calls.push(p); await release.promise; });
  await waitFor(() => gate.isProcessing(1));
  await gate.enqueue(2, { ctx: 2, prompt: "fast" }, async (_c, p) => { calls.push(p); });
  await waitFor(() => calls.includes("fast"));
  assert.equal(gate.isProcessing(1), true);
  assert.equal(gate.isProcessing(2), false);
  release.resolve();
  await waitFor(() => !gate.isProcessing(1));
});

test("the newest processFn is used for a buffered batch", async () => {
  const gate = createFlushGate({ batchDelayMs: 5 });
  const release = deferred();
  const seen = [];
  await gate.enqueue(1, { ctx: 1, prompt: "x" }, async () => { seen.push("old"); await release.promise; });
  await waitFor(() => gate.isProcessing(1));
  await gate.enqueue(1, { ctx: 2, prompt: "y" }, async () => { seen.push("new"); });
  release.resolve();
  await waitFor(() => seen.length === 2);
  assert.deepEqual(seen, ["old", "new"]);
});

test("a processFn that rejects is caught and logged; no unhandled rejection, the gate keeps working", async () => {
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  const realError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(" "));
  try {
    const gate = createFlushGate({ batchDelayMs: 5 });
    const calls = [];
    await gate.enqueue(1, { ctx: 1, prompt: "boom" }, async (_c, p) => { calls.push(p); throw new Error("SQLITE_BUSY: database is locked"); });
    await waitFor(() => calls.length === 1 && !gate.isProcessing(1));
    await sleep(20);
    assert.deepEqual(unhandled, [], "processFn failure leaked as an unhandled rejection");
    assert.ok(logged.some((line) => line.includes("SQLITE_BUSY")), "failure was not logged");
    await gate.enqueue(1, { ctx: 2, prompt: "after" }, async (_c, p) => { calls.push(p); });
    await waitFor(() => calls.length === 2);
    assert.equal(calls[1], "after");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    console.error = realError;
  }
});

test("bridge processPrompt: createTask runs inside the try, and marking the task failed cannot throw out of the catch", () => {
  // bridge.js 顶层会连微信、读 token，无法 import；按现有写法核对源码结构。
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "bridge.js"), "utf8");
  const start = source.indexOf("async function processPrompt(ctx, prompt)");
  assert.ok(start >= 0, "processPrompt not found");
  const end = /\r?\n\}\r?\n/.exec(source.slice(start));
  const body = source.slice(start, start + end.index);
  const outerTry = body.search(/\r?\n  try \{/);
  const create = body.indexOf("createTask(");
  assert.ok(outerTry > 0 && create > outerTry, "createTask must be inside processPrompt's outer try");
  const ffStart = body.indexOf("function finalizeFailure");
  assert.ok(ffStart >= 0, "finalizeFailure not found");
  const ffBody = body.slice(ffStart, body.indexOf("\n  }", ffStart));
  assert.match(ffBody, /try\s*\{[\s\S]*failTask\([\s\S]*\}\s*catch/, "failTask inside finalizeFailure must be guarded");
});
