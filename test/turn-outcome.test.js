// PR #14 疑似 bug 第 6 条：/cancel（或空闲超时中断）后，任务被记成 completed，还多发一句「X 无输出。」。
import assert from "node:assert/strict";
import test from "node:test";
import { finalOutcome, streamErrorResult } from "../turn-outcome.js";

function abortError() {
  const err = new Error("This operation was aborted");
  err.name = "AbortError";
  return err;
}

test("an aborted turn is recorded as cancelled and sends no 'no output' reply", () => {
  for (const err of [abortError(), new Error("Claude Code process aborted by user")]) {
    const result = streamErrorResult(err);
    assert.equal(result.text, "");
    assert.deepEqual(finalOutcome(result), { status: "cancelled", reply: "none" }, err.message);
  }
});

test("ordinary outcomes are unchanged: SDK error fails, text completes, a genuinely empty result still says so", () => {
  const sdk = streamErrorResult(new Error("socket hang up"));
  assert.deepEqual(sdk, { text: "SDK 错误: socket hang up", success: false, cancelled: false });
  assert.deepEqual(finalOutcome(sdk), { status: "failed", reply: "error" });
  assert.deepEqual(finalOutcome({ success: false, text: "boom" }), { status: "failed", reply: "error" });
  assert.deepEqual(finalOutcome({ success: true, text: "done" }), { status: "completed", reply: "text" });
  assert.deepEqual(finalOutcome({ success: true, text: "" }), { status: "completed", reply: "empty" });
});
