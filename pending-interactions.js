// 挂起项（等用户回复的东西）的状态机，从 bridge.js 抽出，便于单独测试。
//
// 挂起项有两大类：
//   - 工具审批（permission）：回复 1 / 3 / 4 会放行工具调用，是权限动作
//   - 选项类：AI 提出的问题（question）、快捷回复（quick_reply）、/model /effort 的选择列表（model_select / effort_select）
//
// 每个对话（chatId）一份状态：
//   active    —— 当前正在等回复的那一项（同一时刻只有一项）
//   suspended —— 被工具审批暂停、等审批结束后再发给用户的选项类挂起项（最多一项，新的顶替旧的并注明）
//   permQueue —— 工具审批排队：同一对话一次只展示一条，答完（或超时、被命令结束）才发下一条
//
// 几条不变量：
//   1. 选项类挂起项的回复永远不会被解释成工具审批：审批消息发出前已挂着的选项被暂停；
//      审批期间新来的选项不发给用户，等审批结束再发；只有当前挂起项是审批时，回复才会被当成审批决定。
//      真正起保护作用的是：①挂起项要等审批消息发送成功（notify 返回）后才切成审批；②入站消息按顺序逐条处理。
//      另有一层「到达序号」判断（route 里的 acceptAfterSeq），在 bridge 当前的调用路径上永远不会命中——
//      文本消息从 stamp() 到 route() 之间没有 await，monitor 又逐条 await onMessage。它是防御性的：
//      将来如果在 stamp 和 route 之间出现异步间隙，才会把「审批切换之前到达、之后才路由」的回复挡掉。
//      仍然存在的窗口：用户在审批消息到手机之前发出、桥在审批消息发出之后才开始处理的回复，会被当成审批决定。
//   2. 被审批顶掉的选项不会悄悄消失：审批结束后重新发出，并说明审批是处理了还是超时了。
//   3. 发给用户的「挂起提示」（审批消息、选项消息、恢复消息）按对话串行发送，
//      所以不会出现「先看到审批、再看到问题、回问题的数字被当成审批」的交错。
//   4. 已注册的斜杠命令在挂起期间照常执行，挂起项怎么收尾见 commandEffect()。

import { parsePermissionReply } from "./approval-reply.js";

/** bridge.js handleCommand 里注册了的命令；其余以 / 开头的文本当普通文本（与原来一致） */
export const REGISTERED_COMMANDS = Object.freeze([
  "/help", "/cancel", "/new", "/resume", "/sessions", "/status",
  "/model", "/effort", "/verbose", "/dir", "/backend",
]);

/**
 * 选项回复解析：整条去掉首尾空白后恰好是 1..count 的编号才算选中，返回编号（从 1 起）；否则 null（当自由文本）。
 * 「2 好的」「2.」「02」「２」都不算选中。
 */
export function parseOptionReply(text, count) {
  const trimmed = String(text ?? "").trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return null;
  const num = Number(trimmed);
  return num >= 1 && num <= count ? num : null;
}

/**
 * 斜杠命令的规范化解析：去掉首尾空白后，以 / 开头才算命令。返回 { cmd（小写）, args（单空格拼接） }，否则 null。
 * commandEffect（判断挂起项怎么收尾）和 bridge.js handleCommand（执行命令）都用它，
 * 保证「被当成命令」与「真的按命令执行」是同一份文本，不会出现挂起项被清掉、命令却没执行的情况。
 */
export function parseCommand(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed.startsWith("/")) return null;
  const parts = trimmed.split(/\s+/);
  return { cmd: parts[0].toLowerCase(), args: parts.slice(1).join(" ").trim() };
}

/**
 * 斜杠命令在挂起期间的收尾方式。不是已注册命令返回 null。
 *   reset  —— 放弃当前对话上下文：结束所有挂起项（审批按拒绝，选项作废）后执行命令
 *             /cancel、/new、带参数的 /resume、带参数的 /backend
 *   select —— 会弹出新的选择列表：/model、/effort 不带参数
 *   keep   —— 只查看或改设置，不影响挂起项：其余已注册命令（含不带参数的 /resume、/backend，它们只打印用法/列表）
 */
export function commandEffect(text) {
  const parsed = parseCommand(text);
  if (!parsed) return null;
  const { cmd } = parsed;
  if (!REGISTERED_COMMANDS.includes(cmd)) return null;
  const hasArgs = parsed.args.length > 0;
  if (cmd === "/cancel" || cmd === "/new") return { cmd, effect: "reset" };
  if ((cmd === "/resume" || cmd === "/backend") && hasArgs) return { cmd, effect: "reset" };
  if ((cmd === "/model" || cmd === "/effort") && !hasArgs) return { cmd, effect: "select" };
  return { cmd, effect: "keep" };
}

export const TEXT = Object.freeze({
  approvalOverOther:
    "⚠️ 现在等待的是工具审批，不是刚才的问题。\n" +
    "刚才的问题先暂停，审批处理完会重新发给你；这条消息之前发出的回复都不算审批。\n\n",
  restoredAfterAllow: "✅ 工具审批已通过。下面的问题还在等你回复：\n\n",
  restoredAfterDeny: "🚫 工具审批已拒绝。下面的问题还在等你回复：\n\n",
  restoredAfterSendFailure: "⚠️ 工具审批消息发送失败。下面的问题还在等你回复：\n\n",
  restoredAfterTimeout: "⏱ 工具审批超时，已按拒绝处理。下面的问题还在等你回复：\n\n",
  replacedEarlier: "（之前的问题选项已作废，数字回复只对应下面这些）\n\n",
  choicesDropped: "刚才的问题选项已作废。",
  approvalsDenied: "等待中的工具审批已按拒绝处理。",
  approvalStillPending: "🔒 上面的工具审批还在等你回复（1 允许 / 2 拒绝 / 3 始终允许 / 4 YOLO）。",
  selectBlocked: "🔒 请先回复上面的工具审批，再切换模型或思考深度。",
});

const isChoiceType = (type) => type === "question" || type === "quick_reply";

/**
 * @param {object} [options]
 * @param {Function} [options.setTimer]   - 默认 setTimeout（测试注入）
 * @param {Function} [options.clearTimer] - 默认 clearTimeout
 * @param {Function} [options.onError]    - 恢复消息发送失败等非致命错误的日志回调
 */
export function createPendingInteractions(options = {}) {
  const {
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    onError = (err) => console.error(`[pending] ${err?.message || err}`),
  } = options;

  const chats = new Map(); // chatId -> state
  let seq = 0; // 入站消息的全局到达序号

  function state(chatId) {
    if (!chats.has(chatId)) {
      chats.set(chatId, { active: null, suspended: null, permQueue: [], lock: Promise.resolve(), gen: 0 });
    }
    return chats.get(chatId);
  }

  /** 按对话串行执行发送 + 状态登记（见不变量 3） */
  function withLock(chatId, fn) {
    const st = state(chatId);
    const run = st.lock.then(fn);
    st.lock = run.catch(() => {});
    return run;
  }

  /** 入站消息开始处理时调用（同步、在任何 await 之前），返回到达序号；用途见文件头不变量 1（防御性判断） */
  function stamp() {
    seq += 1;
    return seq;
  }

  function permissionPhase(st) {
    return st.permQueue.length > 0;
  }

  // ── 选项类挂起项 ──

  /**
   * 发出一个选项类挂起项（question / quick_reply / model_select / effort_select）。
   * item: { type, text, notify(text) => Promise, options?: string[], resolve?: (text) => any }
   * 审批进行中（排队或等回复）时不发，暂存到审批结束；否则先发消息再登记为当前挂起项。
   * 返回 "shown" | "deferred" | "dropped"（发送期间被 reset 命令清掉）
   */
  function offer(chatId, item) {
    return withLock(chatId, async () => {
      const st = state(chatId);
      if (permissionPhase(st)) {
        if (st.suspended) item.replacedEarlier = true;
        st.suspended = item;
        return "deferred";
      }
      const gen = st.gen;
      const replacing = st.active && st.active.type !== "permission";
      await item.notify((replacing ? TEXT.replacedEarlier : "") + item.text);
      if (st.gen !== gen) return "dropped";
      st.active = item;
      return "shown";
    });
  }

  /** 审批结果 → 重发问题时的开头说明（与实际发生的事一致） */
  function restorePrefix(how) {
    if (how === "timeout") return TEXT.restoredAfterTimeout;
    if (how === "allow" || how === "always" || how === "yolo") return TEXT.restoredAfterAllow;
    if (how === null || how === undefined) return TEXT.restoredAfterSendFailure;
    return TEXT.restoredAfterDeny;
  }

  /**
   * 审批结束后重发暂存的选项。signals 是刚结束那条审批的中断信号：
   * 本轮已被中断（/cancel 以外的取消、空闲超时、SDK 中断、进程收尾）时，暂存的问题属于已经结束的任务，直接丢弃不重发。
   * 在拿到锁之后才检查，所以「审批刚答复、重发还在排队时本轮被中断」也会丢弃。
   */
  function restoreSuspended(chatId, how, signals = []) {
    return withLock(chatId, async () => {
      const st = state(chatId);
      if (permissionPhase(st) || !st.suspended) return;
      if (signals.some((signal) => signal?.aborted)) {
        st.suspended = null;
        return;
      }
      const item = st.suspended;
      st.suspended = null;
      const gen = st.gen;
      let prefix = restorePrefix(how);
      if (item.replacedEarlier) prefix += TEXT.replacedEarlier;
      try {
        await item.notify(prefix + item.text);
      } catch (err) {
        onError(err);
      }
      if (st.gen !== gen) return;
      if (!st.active) st.active = item;
    });
  }

  // ── 工具审批 ──

  /**
   * 发起一次工具审批。同一对话排队，一次只展示一条。
   * req: { text, notify(text) => Promise, timeoutMs, precheck?: () => choice|null, signals?: AbortSignal[] }
   *   precheck 在轮到它时调用：返回非空就直接以该结果结束（例如前一条刚选了 YOLO / 始终允许），不再打扰用户。
   *   时序：上一条的 resolve 先于下一条的 precheck 执行，等待上一条结果的代码（bridge 里设 yolo / alwaysAllowed）
   *   在 precheck 之前就已跑完。
   * resolve 为 "allow" | "deny" | "always" | "yolo" | "cancel" | "timeout"；发送审批消息失败时 reject。
   */
  function requestPermission(chatId, req) {
    const st = state(chatId);
    return new Promise((resolveChoice, rejectChoice) => {
      const signals = (req.signals || []).filter(Boolean);
      const entry = { ...req, signals, resolveChoice, rejectChoice, settled: false, timer: null };
      if (signals.some((signal) => signal.aborted)) {
        resolveChoice("deny");
        return;
      }
      st.permQueue.push(entry);
      // 本轮被中断（/cancel、空闲超时、SDK 取消这次工具调用）：审批按拒绝结束，不留在队列里挡住后面的审批
      for (const signal of signals) {
        signal.addEventListener("abort", () => settle(chatId, entry, "deny"), { once: true });
      }
      if (st.permQueue.length === 1) startNext(chatId);
    });
  }

  function startNext(chatId) {
    return withLock(chatId, async () => {
      const st = state(chatId);
      const entry = st.permQueue[0];
      if (!entry || entry.started) return;
      entry.started = true;

      const pre = entry.precheck ? entry.precheck() : null;
      if (pre) {
        settle(chatId, entry, pre);
        return;
      }

      const otherPending = (st.active && st.active.type !== "permission") || st.suspended;
      try {
        await entry.notify((otherPending ? TEXT.approvalOverOther : "") + entry.text);
      } catch (err) {
        settle(chatId, entry, null, err);
        return;
      }
      if (entry.settled) return; // 发送期间被 reset 命令结束了

      // 暂停已挂着的选项；审批期间暂存的那个更新，保留它
      if (st.active && st.active.type !== "permission") {
        if (st.suspended) st.suspended.replacedEarlier = true;
        else st.suspended = st.active;
      }
      st.active = { type: "permission", entry, acceptAfterSeq: seq };
      entry.timer = setTimer(() => settle(chatId, entry, "timeout"), entry.timeoutMs);
    });
  }

  /** 结束一条审批；advance=false 时不推进队列（reset 批量结束时用） */
  function settle(chatId, entry, choice, error = null, { advance = true } = {}) {
    if (entry.settled) return;
    entry.settled = true;
    if (entry.timer) clearTimer(entry.timer);
    const st = state(chatId);
    const idx = st.permQueue.indexOf(entry);
    if (idx >= 0) st.permQueue.splice(idx, 1);
    if (st.active?.type === "permission" && st.active.entry === entry) st.active = null;

    if (error) entry.rejectChoice(error);
    else entry.resolveChoice(choice);

    if (!advance) return;
    if (st.permQueue.length > 0) startNext(chatId);
    else if (st.suspended) restoreSuspended(chatId, error ? null : choice, entry.signals);
  }

  /** 结束这个对话的全部挂起项。审批里正在展示的那条按 text 解析（/cancel → "cancel"，其余 → "deny"），排队的按拒绝 */
  function reset(chatId, text) {
    const st = state(chatId);
    st.gen += 1;
    let deniedApprovals = 0;
    const active = st.active;
    const droppedChoices = Boolean((active && active.type !== "permission") || st.suspended);
    st.active = null;
    st.suspended = null;
    const queue = st.permQueue.slice();
    for (const entry of queue) {
      const isShown = active?.type === "permission" && active.entry === entry;
      settle(chatId, entry, isShown ? parsePermissionReply(text) : "deny", null, { advance: false });
      deniedApprovals += 1;
    }
    return { deniedApprovals, droppedChoices };
  }

  /**
   * 路由一条入站文本（同步改状态）。seq 为 stamp() 返回的到达序号。返回：
   *   { kind: "approval" }                       已作为审批决定处理
   *   { kind: "answer", prompt }                 回答了问题 / 快捷回复，把 prompt 交给 AI
   *   { kind: "select", resolve }                回答了 /model /effort 的选择列表，调用 resolve(text)
   *   { kind: "command", cmd, effect, deniedApprovals, droppedChoices, approvalStillPending }
   *                                               已注册命令：按命令执行（挂起项已按 effect 收尾）
   *   { kind: "blocked" }                        审批进行中收到会弹选择列表的命令：不执行，提示先回审批
   *   { kind: "none" }                           与挂起项无关，按原流程（命令或发给 AI）
   *
   * options.willApply({ cmd, args }) => boolean：reset 类命令会不会真的生效（例如 /backend 的名字是否可用、
   *   /resume 的序号是否在列表里）。返回 false 时按 keep 处理，挂起项原样保留；不传则视为都会生效。
   *   在作废挂起项之前同步判断，不会留下「挂起项已清、命令却失败」的中间状态。
   */
  function route(chatId, text, msgSeq, { willApply } = {}) {
    const st = chats.get(chatId);
    const eff = commandEffect(text);

    if (eff) {
      let effect = eff.effect;
      if (effect === "reset" && willApply && !willApply(parseCommand(text))) effect = "keep";
      const base = { kind: "command", cmd: eff.cmd, effect, deniedApprovals: 0, droppedChoices: false, approvalStillPending: false };
      if (!st || (!st.active && !st.suspended && st.permQueue.length === 0)) return base;
      if (effect === "reset") return { ...base, ...reset(chatId, text) };
      if (permissionPhase(st)) {
        if (effect === "select") return { kind: "blocked" };
        return { ...base, approvalStillPending: st.active?.type === "permission" };
      }
      // 选项类挂起：keep 保留；select 由新的列表顶替（offer 时注明旧选项作废）
      return base;
    }

    if (!st || !st.active) return { kind: "none" };
    const item = st.active;

    if (item.type === "permission") {
      // 防御性判断：审批切换之前取号、之后才路由的回复不算审批。bridge 当前路径上 stamp 与 route 之间
      // 没有 await，这里不会命中；真正的保护是「发送成功后才切成审批」加处理顺序（见文件头不变量 1）
      if (msgSeq <= item.acceptAfterSeq) return { kind: "none" };
      settle(chatId, item.entry, parsePermissionReply(text));
      return { kind: "approval" };
    }

    st.active = null;
    if (isChoiceType(item.type)) {
      const num = parseOptionReply(text, item.options.length);
      return { kind: "answer", prompt: num ? item.options[num - 1] : text };
    }
    return { kind: "select", resolve: item.resolve };
  }

  /** 只读快照（测试与 /status 排查用） */
  function snapshot(chatId) {
    const st = chats.get(chatId);
    if (!st) return { active: null, suspended: null, queued: 0 };
    return {
      active: st.active ? st.active.type : null,
      suspended: st.suspended ? st.suspended.type : null,
      queued: st.permQueue.length,
    };
  }

  /** 等这个对话已排队的发送都做完（测试用） */
  async function idle(chatId) {
    let lock;
    do {
      lock = state(chatId).lock;
      await lock;
    } while (lock !== state(chatId).lock);
  }

  return { stamp, offer, requestPermission, route, reset, snapshot, idle };
}
