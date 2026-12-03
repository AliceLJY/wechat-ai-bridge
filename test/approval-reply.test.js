// PR #14 疑似 bug 第 7 条：工具审批的回复按 parseInt 判断，「1 等等」「4你先看看」会被当成 1 / 4（4 = YOLO，之后全部放行）；
// 审批挂起时发 /cancel 只被当成一次拒绝，任务并不会中断。
import assert from "node:assert/strict";
import test from "node:test";
import { parsePermissionReply } from "../approval-reply.js";

test("only a reply that is exactly 1-4 (surrounding whitespace allowed) picks an option", () => {
  assert.equal(parsePermissionReply("1"), "allow");
  assert.equal(parsePermissionReply(" 2 "), "deny");
  assert.equal(parsePermissionReply("3\n"), "always");
  assert.equal(parsePermissionReply("4"), "yolo");
});

test("replies that merely start with a digit are a refusal, never allow/always/YOLO", () => {
  for (const text of ["1 等等", "4你先看看", "3. 好", "4.0", "1,2", "10", "01", "+1", "１", "４", "", "   ", "yes", "允许"]) {
    assert.equal(parsePermissionReply(text), "deny", JSON.stringify(text));
  }
  assert.equal(parsePermissionReply(undefined), "deny");
  assert.equal(parsePermissionReply(null), "deny");
});

test("/cancel while an approval is pending is recognised as a cancel, not just a refusal", () => {
  for (const text of ["/cancel", " /cancel ", "/CANCEL", "/cancel now"]) {
    assert.equal(parsePermissionReply(text), "cancel", JSON.stringify(text));
  }
  for (const text of ["/cancelled", "/new", "cancel"]) {
    assert.equal(parsePermissionReply(text), "deny", JSON.stringify(text));
  }
});
