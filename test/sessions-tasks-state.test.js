// 边界：同一个人连发、切换会话、取消任务后的持久化状态是否干净。
// sessions.js / tasks.js 依赖 bun:sqlite，只在 `bun test` 下运行；`node --test` 下这些用例直接返回（在函数体内判断，Bun 不认 object 形式的 skip）。
// 数据库放临时目录，通过 SESSIONS_DB / TASKS_DB 指过去，不碰仓库里的 *.db。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const isBun = typeof globalThis.Bun !== "undefined";
let sessions = null;
let tasks = null;
let dbRoot = null;

async function load() {
  if (!isBun) return false;
  if (sessions) return true;
  dbRoot = mkdtempSync(join(tmpdir(), "wechat-state-test-"));
  process.env.SESSIONS_DB = join(dbRoot, "sessions.db");
  process.env.TASKS_DB = join(dbRoot, "tasks.db");
  sessions = await import(`../sessions.js?state=${Date.now()}`);
  tasks = await import(`../tasks.js?state=${Date.now()}`);
  return true;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("re-binding a chat archives the previous session instead of losing it", async () => {
  if (!(await load())) return;
  const chat = 1001;
  sessions.setSession(chat, "sess-a", "first", "claude", "owned");
  sessions.setSession(chat, "sess-b", "second", "claude", "owned");
  assert.equal(sessions.peekSession(chat).session_id, "sess-b");
  const ids = sessions.recentSessions(10, { chatId: chat }).map((r) => r.session_id).sort();
  assert.deepEqual(ids, ["sess-a", "sess-b"]);
  assert.equal(sessions.sessionBelongsToChat(chat, "sess-a", "claude", "owned"), true);
});

test("rapid repeated writes of the same session id leave exactly one row", async () => {
  if (!(await load())) return;
  const chat = 1002;
  for (let i = 0; i < 20; i++) sessions.setSession(chat, "same-id", `msg ${i}`, "claude", "owned");
  const rows = sessions.recentSessions(50, { chatId: chat });
  assert.equal(rows.filter((r) => r.session_id === "same-id").length, 1);
});

test("resuming an archived session moves it back out of history (no duplicates)", async () => {
  if (!(await load())) return;
  const chat = 1003;
  sessions.setSession(chat, "old", "", "claude", "owned");
  sessions.setSession(chat, "new", "", "claude", "owned");
  sessions.setSession(chat, "old", "", "claude", "owned");
  const ids = sessions.recentSessions(10, { chatId: chat }).map((r) => r.session_id);
  assert.equal(ids.filter((id) => id === "old").length, 1);
  assert.equal(ids.filter((id) => id === "new").length, 1);
  assert.equal(sessions.peekSession(chat).session_id, "old");
});

test("/new (deleteSession) clears the binding, keeps history, and records the reset time for that chat only", async () => {
  if (!(await load())) return;
  const chat = 1004;
  sessions.setSession(chat, "to-reset", "", "codex", "owned");
  const before = Date.now();
  sessions.deleteSession(chat);
  assert.equal(sessions.getSession(chat), null);
  assert.equal(sessions.peekSession(chat), null);
  assert.ok(sessions.getSessionResetAt(chat) >= before);
  assert.equal(sessions.getSessionResetAt(99999), 0);
  assert.equal(sessions.sessionBelongsToChat(chat, "to-reset", "codex", "owned"), true);
  // 再删一次不会抛错
  sessions.deleteSession(chat);
});

test("a session id is never reported as belonging to a different chat, backend, or ownership", async () => {
  if (!(await load())) return;
  sessions.setSession(2001, "alice-session", "", "claude", "owned");
  assert.equal(sessions.sessionBelongsToChat(2002, "alice-session"), false);
  assert.equal(sessions.sessionBelongsToChat(2001, "alice-session", "codex"), false);
  assert.equal(sessions.sessionBelongsToChat(2001, "alice-session", "claude", "external"), false);
  assert.equal(sessions.sessionBelongsToChat(2001, "alice-session", null, null), true);
  assert.equal(sessions.recentSessions(10, { chatId: 2002 }).length, 0);
});

test("hostile strings are stored verbatim through prepared statements", async () => {
  if (!(await load())) return;
  const chat = 1005;
  const hostile = "x'); DROP TABLE sessions; --";
  sessions.setSession(chat, hostile, "名字\n第二行\u0000尾巴", "claude", "owned");
  assert.equal(sessions.peekSession(chat).session_id, hostile);
  sessions.setChatModel(chat, "' OR 1=1 --");
  assert.equal(sessions.getChatModel(chat), "' OR 1=1 --");
  assert.ok(sessions.recentSessions(100).length >= 1, "sessions table still exists");
});

test("peekSession does not refresh last_active; getSession does", async () => {
  if (!(await load())) return;
  const chat = 1006;
  sessions.setSession(chat, "touch-me", "", "claude", "owned");
  const lastActive = () => sessions.recentSessions(10, { chatId: chat }).find((r) => r.session_id === "touch-me").last_active;
  const t0 = lastActive();
  await sleep(5);
  sessions.peekSession(chat);
  assert.equal(lastActive(), t0);
  await sleep(5);
  sessions.getSession(chat);
  assert.ok(lastActive() > t0);
});

test("per-chat backend/model/effort preferences are isolated and deletable", async () => {
  if (!(await load())) return;
  sessions.setChatBackend(3001, "codex");
  sessions.setChatModel(3001, "model-x");
  sessions.setChatEffort(3001, "high");
  assert.equal(sessions.getChatBackend(3002), null);
  assert.equal(sessions.getChatModel(3002), null);
  assert.equal(sessions.getChatEffort(3002), null);
  sessions.deleteChatModel(3001);
  sessions.deleteChatEffort(3001);
  assert.equal(sessions.getChatModel(3001), null);
  assert.equal(sessions.getChatEffort(3001), null);
  assert.equal(sessions.getChatBackend(3001), "codex");
});

test("chat ids at the edge of the bridge's 31-bit hash range round-trip", async () => {
  if (!(await load())) return;
  for (const chat of [1, 2 ** 31 - 1, 2 ** 31]) {
    sessions.setSession(chat, `edge-${chat}`, "", "claude", "owned");
    assert.equal(sessions.peekSession(chat).session_id, `edge-${chat}`);
  }
});

test("task lifecycle: pending → running → approval_required → cancelled leaves no active task", async () => {
  if (!(await load())) return;
  const chat = 4001;
  const id = tasks.createTask({ chatId: chat, backend: "claude", executor: "direct", capability: "ai_turn", action: "stream_query", promptSummary: "hi" });
  assert.equal(tasks.getActiveTask(chat).status, "pending");
  tasks.markTaskStarted(id);
  assert.equal(tasks.getActiveTask(chat).status, "running");
  tasks.setTaskApprovalRequired(id, "Bash");
  const waiting = tasks.getActiveTask(chat);
  assert.equal(waiting.status, "approval_required");
  assert.equal(waiting.approval_tool, "Bash");
  tasks.cancelTask(id, "user cancelled");
  assert.equal(tasks.getActiveTask(chat), null);
  const row = tasks.recentTasks(chat, 10).find((r) => r.task_id === id);
  assert.equal(row.status, "cancelled");
  assert.equal(row.result_summary, "user cancelled");
  assert.ok(row.finished_at >= row.created_at);
});

test("rejecting an approval ends the task as failed; another chat's active task is untouched", async () => {
  if (!(await load())) return;
  const mine = tasks.createTask({ chatId: 4002, backend: "claude", executor: "direct", capability: "ai_turn", action: "q" });
  const theirs = tasks.createTask({ chatId: 4003, backend: "claude", executor: "direct", capability: "ai_turn", action: "q" });
  tasks.markTaskStarted(mine);
  tasks.markTaskStarted(theirs);
  tasks.setTaskApprovalRequired(mine, "Write");
  tasks.markTaskRejected(mine, "Write");
  assert.equal(tasks.getActiveTask(4002), null);
  const row = tasks.recentTasks(4002, 10).find((r) => r.task_id === mine);
  assert.equal(row.status, "failed");
  assert.equal(row.approval_state, "rejected");
  assert.equal(tasks.getActiveTask(4003).task_id, theirs);
});

test("back-to-back tasks for one chat get distinct ids and the newest is the active one", async () => {
  if (!(await load())) return;
  const chat = 4004;
  const ids = new Set();
  for (let i = 0; i < 25; i++) {
    ids.add(tasks.createTask({ chatId: chat, backend: "claude", executor: "direct", capability: "ai_turn", action: "q", promptSummary: `m${i}` }));
  }
  assert.equal(ids.size, 25);
  const last = [...ids].at(-1);
  for (const id of ids) if (id !== last) tasks.completeTask(id, "done");
  assert.equal(tasks.getActiveTask(chat).task_id, last);
  tasks.failTask(last, "boom", "EXECUTOR_ERROR");
  assert.equal(tasks.getActiveTask(chat), null);
  // recentTasks 按毫秒级 updated_at 排序，同一毫秒内先后不定，所以按 id 找
  const failed = tasks.recentTasks(chat, 50).find((r) => r.task_id === last);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error_code, "EXECUTOR_ERROR");
});

test("cleanup: remove the temporary databases", () => {
  if (!dbRoot) return;
  try {
    rmSync(dbRoot, { recursive: true, force: true });
  } catch {
    // Windows 上 SQLite 仍持有文件句柄时删不掉，留给系统临时目录清理
  }
});

// PR #14 疑似 bug 第 6 条：已取消 / 已完成的任务不能被后来的 started / approved / completed / failed 改回去。
test("a cancelled or completed task stays that way; a tool rejection can still be followed by completion", async () => {
  if (!(await load())) return;
  const chat = 6001;
  const make = () => tasks.createTask({ chatId: chat, backend: "claude", executor: "direct", capability: "ai_turn", action: "stream_query" });
  const status = (id) => tasks.recentTasks(chat, 50).find((r) => r.task_id === id).status;

  const cancelled = make();
  tasks.markTaskStarted(cancelled);
  tasks.cancelTask(cancelled, "user cancelled");
  tasks.markTaskStarted(cancelled);
  tasks.markTaskApproved(cancelled, "Bash");
  tasks.completeTask(cancelled, "late result");
  tasks.failTask(cancelled, "late failure", "X");
  assert.equal(status(cancelled), "cancelled");
  assert.equal(tasks.recentTasks(chat, 50).find((r) => r.task_id === cancelled).result_summary, "user cancelled");

  const done = make();
  tasks.markTaskStarted(done);
  tasks.completeTask(done, "ok");
  tasks.markTaskStarted(done);
  tasks.failTask(done, "late", "X");
  tasks.setTaskApprovalRequired(done, "Bash");
  assert.equal(status(done), "completed");
  assert.equal(tasks.getActiveTask(chat), null);

  // 现有流程不受影响：工具被拒（记 failed）后，后续工具获批、本轮正常结束，仍记 completed
  const rejectedThenOk = make();
  tasks.markTaskStarted(rejectedThenOk);
  tasks.markTaskRejected(rejectedThenOk, "Bash");
  assert.equal(status(rejectedThenOk), "failed");
  tasks.markTaskApproved(rejectedThenOk, "Read");
  tasks.completeTask(rejectedThenOk, "ok");
  assert.equal(status(rejectedThenOk), "completed");
});
