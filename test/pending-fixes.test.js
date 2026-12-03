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
// Windows 的 CI 检出时会把换行转成 CRLF；统一成 LF，按 "\n}\n" 找函数结尾才在两个系统上一致
const bridgeSource = readFileSync(join(root, "bridge.js"), "utf8").replace(/\r\n/g, "\n");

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

// ── F5：参数无效的 /resume、/backend 不作废挂起项 ──

test("F5 route：会不会生效由调用方判断，不生效的 reset 类命令按 keep 处理，挂起项原样保留", async () => {
  const willApply = ({ cmd, args }) => !(cmd === "/backend" && args === "nosuch") && !(cmd === "/resume" && args === "99");
  for (const text of ["/backend nosuch", "/resume 99"]) {
    // 审批挂起
    {
      const { pi, notify } = setup();
      const decision = pi.requestPermission(CHAT, permission(notify));
      await pi.idle(CHAT);
      const routed = pi.route(CHAT, text, pi.stamp(), { willApply });
      assert.equal(routed.kind, "command", text);
      assert.equal(routed.effect, "keep", text);
      assert.equal(routed.deniedApprovals, 0, text);
      assert.equal(routed.approvalStillPending, true, text);
      assert.deepEqual(pi.snapshot(CHAT), { active: "permission", suspended: null, queued: 1 }, text);
      assert.deepEqual(pi.route(CHAT, "1", pi.stamp(), { willApply }), { kind: "approval" });
      assert.equal(await decision, "allow", text);
    }
    // 问题挂起
    {
      const { pi, notify } = setup();
      await pi.offer(CHAT, question(notify));
      const routed = pi.route(CHAT, text, pi.stamp(), { willApply });
      assert.equal(routed.droppedChoices, false, text);
      assert.equal(pi.snapshot(CHAT).active, "question", text);
    }
  }
  // 会生效的照旧作废挂起项
  const { pi, notify } = setup();
  const decision = pi.requestPermission(CHAT, permission(notify));
  await pi.idle(CHAT);
  const routed = pi.route(CHAT, "/backend codex", pi.stamp(), { willApply });
  assert.equal(routed.effect, "reset");
  assert.equal(routed.deniedApprovals, 1);
  assert.equal(await decision, "deny");
});

test("F5 bridge.js：route 传入 commandWillApply；它和 handleCommand 用同一组判断函数", () => {
  const onMessage = functionBody(bridgeSource, "async function onMessage(msg)", "// ── 启动 ──");
  assert.ok(/pendingInteractions\.route\(chatId, text, arrivalSeq, \{\s*willApply:/.test(onMessage), "route 应传入 willApply");
  const willApply = functionBody(bridgeSource, "function commandWillApply(chatId, command)", "\n}\n");
  assert.ok(willApply.includes("backendSwitchTarget(") && willApply.includes("resumeTarget("));
  const handle = functionBody(bridgeSource, "async function handleCommand(ctx, text)", "// ── 消息入口 ──");
  assert.ok(handle.includes("backendSwitchTarget(args)"), "/backend 执行用同一判断");
  assert.ok(handle.includes("resumeTarget(chatId, args)"), "/resume 执行用同一判断");
});

// ── F4：任务中断时暂存的问题一并丢弃；正常结束按实际结果写文案 ──

async function suspendedQuestionUnderApproval(extra = {}) {
  const ctx = setup();
  const q = question(ctx.notify);
  await ctx.pi.offer(CHAT, q);
  const decision = ctx.pi.requestPermission(CHAT, permission(ctx.notify, extra));
  await ctx.pi.idle(CHAT);
  assert.deepEqual(ctx.pi.snapshot(CHAT), { active: "permission", suspended: "question", queued: 1 });
  return { ...ctx, q, decision };
}

test("F4 本轮被中断（取消 / 空闲超时 / SDK 中断 / 进程收尾都走 AbortSignal）：暂存的问题丢弃，不再重发", async () => {
  for (const which of [0, 1]) { // 0 = SDK 的单次调用 signal，1 = 本轮 signal
    const signals = [new AbortController(), new AbortController()];
    const { pi, sent, decision } = await suspendedQuestionUnderApproval({ signals: signals.map((c) => c.signal) });
    const before = sent.length;
    signals[which].abort();
    assert.equal(await decision, "deny");
    await pi.idle(CHAT);
    assert.equal(sent.length, before, "中断后不应再发消息");
    assert.deepEqual(pi.snapshot(CHAT), { active: null, suspended: null, queued: 0 });
  }
});

test("F4 审批已答复、问题重发还在排队时本轮被中断：问题不再重发", async () => {
  const ac = new AbortController();
  const { pi, sent, decision } = await suspendedQuestionUnderApproval({ signals: [ac.signal] });
  const before = sent.length;
  pi.route(CHAT, "1", pi.stamp());
  ac.abort(); // 同一个同步段里：审批刚结束、恢复消息尚未发出
  assert.equal(await decision, "allow");
  await pi.idle(CHAT);
  assert.equal(sent.length, before, "中断后不应再发消息");
  assert.equal(pi.snapshot(CHAT).active, null);
});

test("F4 正常结束时重发文案与实际结果一致，问题文本与编号逐字不变", async () => {
  const cases = [
    ["1", "allow", "restoredAfterAllow"],
    ["3", "always", "restoredAfterAllow"],
    ["4", "yolo", "restoredAfterAllow"],
    ["2", "deny", "restoredAfterDeny"],
    ["好的", "deny", "restoredAfterDeny"],
  ];
  for (const [reply, choice, key] of cases) {
    const { pi, sent, q, decision } = await suspendedQuestionUnderApproval();
    pi.route(CHAT, reply, pi.stamp());
    assert.equal(await decision, choice, reply);
    await pi.idle(CHAT);
    assert.equal(typeof PI.TEXT[key], "string", `TEXT.${key}`);
    assert.equal(sent.at(-1), PI.TEXT[key] + q.text, reply);
    assert.deepEqual(pi.route(CHAT, "3", pi.stamp()), { kind: "answer", prompt: "绿色" });
  }
  for (const [key, text] of Object.entries(PI.TEXT)) {
    if (key.startsWith("restoredAfter")) assert.ok(!text.includes("已处理"), `${key} 不应笼统写「已处理」`);
  }
});

test("F4 审批超时：重发文案写超时，问题文本逐字不变", async () => {
  let fire;
  const errors = [];
  const pi = PI.createPendingInteractions({ setTimer: (fn) => { fire = fn; return 1; }, clearTimer: () => {}, onError: (e) => errors.push(e) });
  const sent = [];
  const notify = async (m) => { sent.push(m); };
  const q = question(notify);
  await pi.offer(CHAT, q);
  const decision = pi.requestPermission(CHAT, permission(notify));
  await pi.idle(CHAT);
  fire();
  assert.equal(await decision, "timeout");
  await pi.idle(CHAT);
  assert.equal(sent.at(-1), PI.TEXT.restoredAfterTimeout + q.text);
});

test("F4 审批消息没发出去：暂存的问题重发时说明审批消息发送失败", async () => {
  const { pi, sent, notify } = setup();
  const first = pi.requestPermission(CHAT, permission(notify));
  const failing = pi.requestPermission(CHAT, permission(async () => { throw new Error("send failed"); }));
  await pi.idle(CHAT);
  const q = question(notify);
  assert.equal(await pi.offer(CHAT, q), "deferred");
  pi.route(CHAT, "1", pi.stamp()); // 第一条批准，轮到第二条时发送失败
  assert.equal(await first, "allow");
  await assert.rejects(failing, /send failed/);
  await pi.idle(CHAT);
  assert.equal(sent.at(-1), PI.TEXT.restoredAfterSendFailure + q.text);
  // 审批消息没发出时问题还没挂出去：offer 等锁、轮到时直接正常发出，不带任何审批说明
  const fresh = setup();
  const gate = {};
  const blocker = new Promise((r) => { gate.release = r; });
  const failing2 = fresh.pi.requestPermission(CHAT, permission(async () => { await blocker; throw new Error("x"); }));
  await new Promise((r) => setImmediate(r));
  const q2 = question(fresh.notify);
  const offered = fresh.pi.offer(CHAT, q2);
  gate.release();
  await assert.rejects(failing2, /x/);
  assert.equal(await offered, "shown");
  assert.equal(fresh.sent.at(-1), q2.text);
});
