// 挂起项状态流转的行为测试（pending-interactions.js）。
// 不加载 bridge.js、不联网：notify 是记录消息的替身，定时器可手动触发。
import assert from "node:assert/strict";
import nodeTest from "node:test";
import {
  REGISTERED_COMMANDS,
  TEXT,
  commandEffect,
  createPendingInteractions,
  parseOptionReply,
} from "../pending-interactions.js";

const CHAT = 42;

// 状态机出错时 await 可能永远等不到结果（例如审批期间问题被直接发出、审批再也不会结束）；
// 每条用例加超时，让它以失败结束而不是让整个测试进程挂住
const test = (name, fn) => nodeTest(name, { timeout: 5000 }, fn);
const TIMEOUT_MS = 5 * 60 * 1000;

function fakeTimers() {
  const timers = new Map();
  let nextId = 1;
  return {
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    fireAll() {
      const due = [...timers.values()];
      timers.clear();
      for (const t of due) t.fn();
    },
    get count() {
      return timers.size;
    },
    get lastMs() {
      return [...timers.values()].at(-1)?.ms;
    },
  };
}

function setup() {
  const timers = fakeTimers();
  const errors = [];
  const pi = createPendingInteractions({
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    onError: (err) => errors.push(err),
  });
  const sent = [];
  const notify = async (message) => {
    sent.push(message);
  };
  return { pi, timers, sent, notify, errors };
}

/** 发出的消息里能被手动放行的 notify：用来模拟「审批消息还在发送途中」 */
function gatedNotify(sent) {
  let release;
  const gate = new Promise((r) => { release = r; });
  return {
    notify: async (message) => {
      sent.push(message);
      await gate;
    },
    release: () => release(),
  };
}

const question = (notify, options = ["红色", "蓝色", "绿色"]) => ({
  type: "question",
  text: `❓ 选哪个颜色？\n${options.map((o, i) => `${i + 1}. ${o}`).join("\n")}`,
  notify,
  options,
});

const permission = (notify, tool = "Bash", extra = {}) => ({
  text: `🔒 工具审批\n\n工具: ${tool}`,
  notify,
  timeoutMs: TIMEOUT_MS,
  ...extra,
});

/** 等 promise 落定，返回状态，不阻塞 */
async function peek(promise) {
  const marker = Symbol("pending");
  const result = await Promise.race([promise.then((v) => ({ v }), (e) => ({ e })), new Promise((r) => setImmediate(() => r(marker)))]);
  return result === marker ? "pending" : result;
}

// ── 选项解析 ──

test("选项回复：整条去掉首尾空白后恰好是编号才算选中，其余当自由文本", () => {
  assert.equal(parseOptionReply("2", 3), 2);
  assert.equal(parseOptionReply(" 3\n", 3), 3);
  assert.equal(parseOptionReply("10", 10), 10);
  for (const text of ["2 好的", "2好的", "2.", "2、", "02", "２", "0", "4", "-1", "+2", "1.0", "", "   ", "好的"]) {
    assert.equal(parseOptionReply(text, 3), null, JSON.stringify(text));
  }
  assert.equal(parseOptionReply(undefined, 3), null);
});

// ── 命令分类 ──

test("已注册命令的收尾方式：reset / select / keep；未注册的不算命令", () => {
  const expected = {
    "/cancel": "reset",
    "/new": "reset",
    "/resume 3": "reset",
    "/resume abc123": "reset",
    "/backend codex": "reset",
    "/model": "select",
    "/effort": "select",
    "/help": "keep",
    "/status": "keep",
    "/sessions": "keep",
    "/verbose 2": "keep",
    "/verbose": "keep",
    "/dir /tmp": "keep",
    "/dir": "keep",
    "/model opus": "keep",
    "/effort high": "keep",
    "/resume": "keep",
    "/backend": "keep",
    " /CANCEL ": "reset",
  };
  for (const [text, effect] of Object.entries(expected)) {
    assert.equal(commandEffect(text)?.effect, effect, text);
  }
  for (const text of ["/cancelled", "/foo", "cancel", "1", "", "/"]) {
    assert.equal(commandEffect(text), null, JSON.stringify(text));
  }
  // 清单里每个命令都有分类
  for (const cmd of REGISTERED_COMMANDS) assert.ok(commandEffect(cmd), cmd);
});

// ── 没有审批时的选项类挂起 ──

test("问题挂起：编号映射到选项文本，「2 好的」原样当回答，回答后挂起项清掉", async () => {
  const { pi, notify, sent } = setup();
  assert.equal(await pi.offer(CHAT, question(notify)), "shown");
  assert.equal(sent.length, 1);
  assert.deepEqual(pi.route(CHAT, " 2 ", pi.stamp()), { kind: "answer", prompt: "蓝色" });
  assert.equal(pi.snapshot(CHAT).active, null);

  await pi.offer(CHAT, question(notify));
  assert.deepEqual(pi.route(CHAT, "2 好的", pi.stamp()), { kind: "answer", prompt: "2 好的" });
  await pi.offer(CHAT, { type: "quick_reply", text: "要吗？", notify, options: ["要", "不要"] });
  assert.deepEqual(pi.route(CHAT, "3", pi.stamp()), { kind: "answer", prompt: "3" });
  assert.deepEqual(pi.route(CHAT, "1", pi.stamp()), { kind: "none" });
});

test("新的选项顶替还没回答的旧选项时，消息里注明旧选项已作废", async () => {
  const { pi, notify, sent } = setup();
  await pi.offer(CHAT, question(notify));
  await pi.offer(CHAT, question(notify, ["甲", "乙"]));
  assert.ok(sent[1].startsWith(TEXT.replacedEarlier));
  assert.deepEqual(pi.route(CHAT, "1", pi.stamp()), { kind: "answer", prompt: "甲" });
});

// ── 问题一：挂起期间的斜杠命令 ──

test("问题挂起期间：keep 类命令照常执行、问题保留；未注册的 /xxx 仍当回答", async () => {
  for (const text of ["/help", "/status", "/sessions", "/verbose 1", "/dir /tmp", "/model opus", "/effort high", "/resume", "/backend"]) {
    const { pi, notify } = setup();
    await pi.offer(CHAT, question(notify));
    const routed = pi.route(CHAT, text, pi.stamp());
    assert.equal(routed.kind, "command", text);
    assert.equal(routed.effect, "keep", text);
    assert.equal(routed.droppedChoices, false, text);
    assert.equal(pi.snapshot(CHAT).active, "question", text);
    assert.deepEqual(pi.route(CHAT, "3", pi.stamp()), { kind: "answer", prompt: "绿色" }, text);
  }
  const { pi, notify } = setup();
  await pi.offer(CHAT, question(notify));
  assert.deepEqual(pi.route(CHAT, "/foo bar", pi.stamp()), { kind: "answer", prompt: "/foo bar" });
});

test("问题挂起期间：reset 类命令执行，问题作废", async () => {
  for (const text of ["/cancel", "/new", "/resume 2", "/backend codex"]) {
    const { pi, notify } = setup();
    await pi.offer(CHAT, { type: "quick_reply", text: "好吗？", notify, options: ["好", "不好"] });
    const routed = pi.route(CHAT, text, pi.stamp());
    assert.equal(routed.kind, "command", text);
    assert.equal(routed.effect, "reset", text);
    assert.equal(routed.droppedChoices, true, text);
    assert.equal(routed.deniedApprovals, 0, text);
    assert.deepEqual(pi.snapshot(CHAT), { active: null, suspended: null, queued: 0 }, text);
    assert.deepEqual(pi.route(CHAT, "1", pi.stamp()), { kind: "none" }, text);
  }
});

test("问题挂起期间 /model（不带参数）：命令执行，新的选择列表顶替问题并注明作废", async () => {
  const { pi, notify, sent } = setup();
  await pi.offer(CHAT, question(notify));
  const routed = pi.route(CHAT, "/model", pi.stamp());
  assert.equal(routed.kind, "command");
  assert.equal(routed.effect, "select");
  let picked = null;
  await pi.offer(CHAT, { type: "model_select", text: "选择模型:\n1. A\n2. B", notify, resolve: (t) => { picked = t; } });
  assert.ok(sent.at(-1).startsWith(TEXT.replacedEarlier));
  const sel = pi.route(CHAT, "2", pi.stamp());
  assert.equal(sel.kind, "select");
  sel.resolve("2");
  assert.equal(picked, "2");
});

test("选择列表挂起期间命令同样照常执行（reset 清掉，keep 保留）", async () => {
  const { pi, notify } = setup();
  await pi.offer(CHAT, { type: "effort_select", text: "选择思考深度", notify, resolve: () => {} });
  assert.equal(pi.route(CHAT, "/status", pi.stamp()).effect, "keep");
  assert.equal(pi.snapshot(CHAT).active, "effort_select");
  const routed = pi.route(CHAT, "/new", pi.stamp());
  assert.equal(routed.droppedChoices, true);
  assert.equal(pi.snapshot(CHAT).active, null);
});

// ── 问题二：问题挂起后来审批 ──

test("问题挂起后来审批：审批消息带说明，问题暂停；防御性判断：审批切换前取号、切换后才路由的「1」不算审批（bridge 当前路径不会出现这种先后）", async () => {
  const { pi, sent, notify } = setup();
  await pi.offer(CHAT, question(notify));

  // 用户在审批消息发出之前就回了「1」（本意是选问题的第 1 项）
  const gated = gatedNotify(sent);
  const decision = pi.requestPermission(CHAT, permission(gated.notify));
  await new Promise((r) => setImmediate(r));
  assert.ok(sent[1].startsWith(TEXT.approvalOverOther), "审批消息开头说明现在等的是审批");
  assert.ok(sent[1].includes("🔒 工具审批"));
  const earlySeq = pi.stamp(); // 「1」到达：审批消息还在发送途中
  gated.release();
  await pi.idle(CHAT);
  assert.deepEqual(pi.snapshot(CHAT), { active: "permission", suspended: "question", queued: 1 });

  // 先到达的「1」不是审批决定
  assert.deepEqual(pi.route(CHAT, "1", earlySeq), { kind: "none" });
  assert.equal(await peek(decision), "pending");

  // 审批消息发出之后到达的回复才算
  assert.deepEqual(pi.route(CHAT, "2", pi.stamp()), { kind: "approval" });
  assert.equal(await decision, "deny");

  // 被顶掉的问题重新发出，还能按编号回答
  await pi.idle(CHAT);
  assert.equal(sent.at(-1), TEXT.restoredAfterDeny + sent[0], "重发的问题文本与编号逐字不变");
  assert.deepEqual(pi.route(CHAT, "1", pi.stamp()), { kind: "answer", prompt: "红色" });
});

test("审批消息发送途中用户回了问题：按问题处理，审批照常等之后的回复", async () => {
  const { pi, sent, notify } = setup();
  await pi.offer(CHAT, question(notify));
  const gated = gatedNotify(sent);
  const decision = pi.requestPermission(CHAT, permission(gated.notify));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(pi.route(CHAT, "3", pi.stamp()), { kind: "answer", prompt: "绿色" });
  gated.release();
  await pi.idle(CHAT);
  assert.deepEqual(pi.snapshot(CHAT), { active: "permission", suspended: null, queued: 1 });
  assert.deepEqual(pi.route(CHAT, "1", pi.stamp()), { kind: "approval" });
  assert.equal(await decision, "allow");
  await pi.idle(CHAT);
  assert.equal(sent.length, 2, "没有可恢复的问题，不再发消息");
});

// ── 审批挂起后来问题 ──

test("审批挂起后来问题：问题先不发，审批结束后再发；回审批的「1」只算审批", async () => {
  const { pi, sent, notify } = setup();
  const decision = pi.requestPermission(CHAT, permission(notify));
  await pi.idle(CHAT);
  assert.equal(sent.length, 1);
  assert.ok(!sent[0].startsWith(TEXT.approvalOverOther), "没有别的挂起项时审批消息不加说明");

  assert.equal(await pi.offer(CHAT, question(notify)), "deferred");
  assert.equal(sent.length, 1, "审批期间不发问题");
  assert.deepEqual(pi.snapshot(CHAT), { active: "permission", suspended: "question", queued: 1 });

  assert.deepEqual(pi.route(CHAT, "1", pi.stamp()), { kind: "approval" });
  assert.equal(await decision, "allow");
  await pi.idle(CHAT);
  assert.equal(sent.length, 2);
  assert.equal(sent[1], TEXT.restoredAfterAllow + question(notify).text, "重发的问题文本与编号逐字不变");
  assert.deepEqual(pi.route(CHAT, "1", pi.stamp()), { kind: "answer", prompt: "红色" });
});

test("审批期间先后来了两个问题：只留后一个，发出时注明之前的作废", async () => {
  const { pi, sent, notify } = setup();
  const decision = pi.requestPermission(CHAT, permission(notify));
  await pi.idle(CHAT);
  await pi.offer(CHAT, question(notify));
  await pi.offer(CHAT, question(notify, ["甲", "乙"]));
  pi.route(CHAT, "2", pi.stamp());
  assert.equal(await decision, "deny");
  await pi.idle(CHAT);
  assert.ok(sent.at(-1).includes(TEXT.replacedEarlier));
  assert.deepEqual(pi.route(CHAT, "2", pi.stamp()), { kind: "answer", prompt: "乙" });
});

test("审批解析不放宽：「1 好的」「4你看看」都按拒绝", async () => {
  for (const text of ["1 好的", "4你看看", "２", "01", "允许"]) {
    const { pi, notify } = setup();
    const decision = pi.requestPermission(CHAT, permission(notify));
    await pi.idle(CHAT);
    assert.deepEqual(pi.route(CHAT, text, pi.stamp()), { kind: "approval" }, text);
    assert.equal(await decision, "deny", text);
  }
  const { pi, notify } = setup();
  const d = pi.requestPermission(CHAT, permission(notify));
  await pi.idle(CHAT);
  pi.route(CHAT, " 4 ", pi.stamp());
  assert.equal(await d, "yolo");
});

// ── 审批挂起期间的斜杠命令 ──

test("审批挂起时 /cancel：审批按 cancel（拒绝）结束，再交给命令；问题与排队的审批一并结束", async () => {
  const { pi, notify } = setup();
  await pi.offer(CHAT, question(notify));
  const first = pi.requestPermission(CHAT, permission(notify, "Bash"));
  const second = pi.requestPermission(CHAT, permission(notify, "Write"));
  await pi.idle(CHAT);
  const routed = pi.route(CHAT, "/cancel", pi.stamp());
  assert.equal(routed.kind, "command");
  assert.equal(routed.cmd, "/cancel");
  assert.equal(routed.deniedApprovals, 2);
  assert.equal(routed.droppedChoices, true);
  assert.equal(await first, "cancel");
  assert.equal(await second, "deny");
  await pi.idle(CHAT);
  assert.deepEqual(pi.snapshot(CHAT), { active: null, suspended: null, queued: 0 });
});

test("审批挂起时 /new、/resume <id>、/backend <name>：审批按拒绝结束，命令执行", async () => {
  for (const text of ["/new", "/resume 1", "/backend codex"]) {
    const { pi, notify } = setup();
    const decision = pi.requestPermission(CHAT, permission(notify));
    await pi.idle(CHAT);
    const routed = pi.route(CHAT, text, pi.stamp());
    assert.equal(routed.kind, "command", text);
    assert.equal(routed.deniedApprovals, 1, text);
    assert.equal(await decision, "deny", text);
  }
});

test("审批挂起时查看类命令照常执行，审批继续等；会弹列表的 /model /effort 被拦下", async () => {
  for (const text of ["/help", "/status", "/sessions", "/verbose 0", "/dir /tmp", "/model opus", "/effort low", "/resume", "/backend"]) {
    const { pi, notify } = setup();
    const decision = pi.requestPermission(CHAT, permission(notify));
    await pi.idle(CHAT);
    const routed = pi.route(CHAT, text, pi.stamp());
    assert.equal(routed.kind, "command", text);
    assert.equal(routed.approvalStillPending, true, text);
    assert.equal(await peek(decision), "pending", text);
    pi.route(CHAT, "1", pi.stamp());
    assert.equal(await decision, "allow", text);
  }
  for (const text of ["/model", "/effort"]) {
    const { pi, notify } = setup();
    const decision = pi.requestPermission(CHAT, permission(notify));
    await pi.idle(CHAT);
    assert.deepEqual(pi.route(CHAT, text, pi.stamp()), { kind: "blocked" }, text);
    assert.equal(await peek(decision), "pending", text);
  }
});

// ── 超时 ──

test("审批超时：按 timeout 结束，被暂停的问题重新发出并说明超时", async () => {
  const { pi, sent, notify, timers } = setup();
  await pi.offer(CHAT, question(notify));
  const decision = pi.requestPermission(CHAT, permission(notify));
  await pi.idle(CHAT);
  assert.equal(timers.count, 1);
  assert.equal(timers.lastMs, TIMEOUT_MS);
  timers.fireAll();
  assert.equal(await decision, "timeout");
  await pi.idle(CHAT);
  assert.equal(sent.at(-1), TEXT.restoredAfterTimeout + sent[0], "重发的问题文本与编号逐字不变");
  assert.equal(pi.snapshot(CHAT).active, "question");
  // 超时之后的「1」回答问题，不会再碰审批
  assert.deepEqual(pi.route(CHAT, "1", pi.stamp()), { kind: "answer", prompt: "红色" });
});

test("回复了审批就清掉计时器；超时后才到的回复不算审批", async () => {
  const { pi, notify, timers } = setup();
  const a = pi.requestPermission(CHAT, permission(notify));
  await pi.idle(CHAT);
  pi.route(CHAT, "1", pi.stamp());
  await a;
  assert.equal(timers.count, 0);

  const b = pi.requestPermission(CHAT, permission(notify));
  await pi.idle(CHAT);
  timers.fireAll();
  assert.equal(await b, "timeout");
  assert.deepEqual(pi.route(CHAT, "1", pi.stamp()), { kind: "none" });
});

// ── 同一个对话连续两条审批 ──

test("同一对话同时来两条审批：一次只展示一条，答完第一条才发第二条", async () => {
  const { pi, sent, notify } = setup();
  const a = pi.requestPermission(CHAT, permission(notify, "Bash"));
  const b = pi.requestPermission(CHAT, permission(notify, "Write"));
  await pi.idle(CHAT);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].includes("Bash"));
  assert.equal(pi.snapshot(CHAT).queued, 2);

  pi.route(CHAT, "1", pi.stamp());
  assert.equal(await a, "allow");
  await pi.idle(CHAT);
  assert.equal(sent.length, 2);
  assert.ok(sent[1].includes("Write"));
  assert.equal(await peek(b), "pending");
  pi.route(CHAT, "2", pi.stamp());
  assert.equal(await b, "deny");
});

test("连续两条审批：防御性判断：第二条审批切换前取号、切换后才路由的重复「1」不算批准（bridge 当前路径不会出现这种先后）", async () => {
  const { pi, sent, notify } = setup();
  const a = pi.requestPermission(CHAT, permission(notify, "Bash"));
  await pi.idle(CHAT);
  pi.route(CHAT, "1", pi.stamp());
  assert.equal(await a, "allow");

  const gated = gatedNotify(sent);
  const b = pi.requestPermission(CHAT, permission(gated.notify, "Write"));
  const duplicateSeq = pi.stamp(); // 用户手快多发的「1」，第二条审批消息还没发出去
  gated.release();
  await pi.idle(CHAT);
  assert.deepEqual(pi.route(CHAT, "1", duplicateSeq), { kind: "none" });
  assert.equal(await peek(b), "pending");
  pi.route(CHAT, "2", pi.stamp());
  assert.equal(await b, "deny");
});

test("排队中的审批在轮到时先过 precheck：前一条选了 YOLO 就直接放行，不再发消息", async () => {
  const { pi, sent, notify } = setup();
  // 仿照 bridge：等审批结果的代码拿到 yolo 后设置状态，排队的下一条在 precheck 里读这个状态
  let yolo = false;
  const precheck = () => (yolo ? "allow" : null);
  const ask = (tool) => pi.requestPermission(CHAT, permission(notify, tool, { precheck })).then((choice) => {
    if (choice === "yolo") yolo = true;
    return choice;
  });
  const a = ask("Bash");
  const b = ask("Write");
  const c = ask("Read");
  await pi.idle(CHAT);
  pi.route(CHAT, "4", pi.stamp());
  assert.equal(await a, "yolo");
  assert.equal(await b, "allow");
  assert.equal(await c, "allow");
  await pi.idle(CHAT);
  assert.equal(sent.length, 1);
});

test("排队中的审批：前一条只是允许（1）时，下一条照常发消息等回复", async () => {
  const { pi, sent, notify } = setup();
  const a = pi.requestPermission(CHAT, permission(notify, "Bash", { precheck: () => null }));
  const b = pi.requestPermission(CHAT, permission(notify, "Write", { precheck: () => null }));
  await pi.idle(CHAT);
  pi.route(CHAT, "1", pi.stamp());
  assert.equal(await a, "allow");
  await pi.idle(CHAT);
  assert.equal(sent.length, 2);
  assert.equal(await peek(b), "pending");
  pi.route(CHAT, "2", pi.stamp());
  assert.equal(await b, "deny");
});

// ── 中断与出错 ──

test("本轮被中断（AbortSignal）：审批按拒绝结束、不挡住下一轮的审批", async () => {
  const { pi, sent, notify } = setup();
  const ac = new AbortController();
  const a = pi.requestPermission(CHAT, permission(notify, "Bash", { signals: [ac.signal, undefined] }));
  await pi.idle(CHAT);
  ac.abort();
  assert.equal(await a, "deny");
  assert.equal(pi.snapshot(CHAT).active, null);

  const b = pi.requestPermission(CHAT, permission(notify, "Write"));
  await pi.idle(CHAT);
  assert.ok(sent.at(-1).includes("Write"));
  pi.route(CHAT, "1", pi.stamp());
  assert.equal(await b, "allow");

  const aborted = new AbortController();
  aborted.abort();
  assert.equal(await pi.requestPermission(CHAT, permission(notify, "Read", { signals: [aborted.signal] })), "deny");
});

test("审批消息发送失败：这条审批 reject，队列继续推进", async () => {
  const { pi, sent, notify } = setup();
  const failing = pi.requestPermission(CHAT, permission(async () => { throw new Error("send failed"); }));
  const next = pi.requestPermission(CHAT, permission(notify, "Write"));
  await assert.rejects(failing, /send failed/);
  await pi.idle(CHAT);
  assert.ok(sent.at(-1).includes("Write"));
  pi.route(CHAT, "1", pi.stamp());
  assert.equal(await next, "allow");
});

test("恢复问题的消息发送失败只记日志，问题仍可回答", async () => {
  const { pi, notify, errors } = setup();
  let fail = false;
  const flaky = async (m) => { if (fail) throw new Error("boom"); return notify(m); };
  await pi.offer(CHAT, question(flaky));
  const d = pi.requestPermission(CHAT, permission(notify));
  await pi.idle(CHAT);
  fail = true;
  pi.route(CHAT, "2", pi.stamp());
  await d;
  await pi.idle(CHAT);
  assert.equal(errors.length, 1);
  assert.deepEqual(pi.route(CHAT, "1", pi.stamp()), { kind: "answer", prompt: "红色" });
});

test("审批消息发送途中被 /cancel 结束：发完后不再登记为挂起", async () => {
  const { pi, sent } = setup();
  const gated = gatedNotify(sent);
  const decision = pi.requestPermission(CHAT, permission(gated.notify));
  await new Promise((r) => setImmediate(r));
  const routed = pi.route(CHAT, "/cancel", pi.stamp());
  assert.equal(routed.deniedApprovals, 1);
  assert.equal(await decision, "deny");
  gated.release();
  await pi.idle(CHAT);
  assert.deepEqual(pi.snapshot(CHAT), { active: null, suspended: null, queued: 0 });
});

test("不同对话的挂起项互不影响", async () => {
  const { pi, notify } = setup();
  await pi.offer(1, question(notify));
  const d = pi.requestPermission(2, permission(notify));
  await pi.idle(2);
  assert.deepEqual(pi.route(1, "1", pi.stamp()), { kind: "answer", prompt: "红色" });
  assert.equal(await peek(d), "pending");
  pi.route(2, "1", pi.stamp());
  assert.equal(await d, "allow");
});
