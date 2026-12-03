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
    const result = streamErrorResult(err, { aborted: true });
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

// 审查建议：是否「被中断」只看本轮的中断信号有没有触发，不看错误消息里有没有 "aborted"。
// 否则后端因超时、连接断开等非用户原因抛出带 "aborted" 的错误时，会被静默记成取消，用户收不到任何提示。
test("an error whose message merely mentions 'aborted' is a failure the user is told about when the abort signal did not fire", () => {
  for (const message of ["The operation was aborted due to timeout", "socket connection was aborted by peer"]) {
    const result = streamErrorResult(new Error(message), { aborted: false });
    assert.equal(result.cancelled, false, message);
    assert.equal(result.text, `SDK 错误: ${message}`);
    assert.deepEqual(finalOutcome(result), { status: "failed", reply: "error" }, message);
  }
  const timeout = new Error("The operation was aborted due to timeout");
  timeout.name = "AbortError";
  assert.deepEqual(finalOutcome(streamErrorResult(timeout, { aborted: false })), { status: "failed", reply: "error" });
});

test("once the abort signal has fired the turn is cancelled whatever the error says", () => {
  for (const err of [new Error("boom"), new Error("socket hang up"), abortError(), null, "string error"]) {
    const result = streamErrorResult(err, { aborted: true });
    assert.deepEqual(finalOutcome(result), { status: "cancelled", reply: "none" }, String(err?.message ?? err));
  }
});
