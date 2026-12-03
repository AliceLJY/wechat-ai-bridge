// PR #16 审查后的修复用例（F2 / F5 / F4 / 测试加固）。
// 用 namespace import：某个导出还不存在时只让对应用例失败，不让整个文件加载失败。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import * as PI from "../pending-interactions.js";

// 状态机出错时 await 可能永远等不到结果；加超时让用例以失败结束而不是挂住
const test = (name, fn) => nodeTest(name, { timeout: 5000 }, fn);

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bridgeSource = readFileSync(join(root, "bridge.js"), "utf8");

function functionBody(source, signature, endMarker) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `${signature} not found`);
  const end = source.indexOf(endMarker, start);
  assert.ok(end > start, `${endMarker} not found after ${signature}`);
  return source.slice(start, end);
}

const CHAT = 7;
function setup() {
  const errors = [];
  const pi = PI.createPendingInteractions({ setTimer: () => 0, clearTimer: () => {}, onError: (e) => errors.push(e) });
  const sent = [];
  const notify = async (m) => { sent.push(m); };
  return { pi, sent, notify, errors };
}
const question = (notify) => ({
  type: "question",
  text: "❓ 选哪个颜色？\n\n1. 红色\n2. 蓝色\n3. 绿色\n\n请回复对应数字：",
  notify,
  options: ["红色", "蓝色", "绿色"],
});
const permission = (notify, extra = {}) => ({ text: "🔒 工具审批\n\n工具: Bash", notify, timeoutMs: 1000, ...extra });

// ── F2：判断「是不是命令」与执行命令用同一份规范化文本 ──

test("F2 parseCommand：去掉首尾空白后取命令名（小写）与参数；不以 / 开头返回 null", () => {
  assert.equal(typeof PI.parseCommand, "function", "pending-interactions.js 应导出 parseCommand");
  assert.deepEqual(PI.parseCommand(" /new"), { cmd: "/new", args: "" });
  assert.deepEqual(PI.parseCommand("\t/Resume   abc  def \n"), { cmd: "/resume", args: "abc def" });
  assert.deepEqual(PI.parseCommand("/cancel@bot"), { cmd: "/cancel@bot", args: "" });
  assert.equal(PI.parseCommand("／cancel"), null, "全角斜杠不算命令");
  assert.equal(PI.parseCommand("hello /new"), null);
  // 分类结果与原来一致
  assert.equal(PI.commandEffect(" /new")?.effect, "reset");
  assert.equal(PI.commandEffect("／cancel"), null);
  assert.equal(PI.commandEffect("/cancel@bot"), null);
});

test("F2 bridge.js：handleCommand 用 parseCommand 取命令与参数，不再自己 split 未规范化的原文", () => {
  const body = functionBody(bridgeSource, "async function handleCommand(ctx, text)", "switch (cmd)");
  assert.ok(body.includes("parseCommand(text)"), "handleCommand 应调用 parseCommand(text)");
  assert.ok(!body.includes("text.split("), "handleCommand 不应再对原文 split");
});
