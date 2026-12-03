// 边界：微信长轮询收到的东西不规整时，监听器和桥的取文本函数怎么处理。
// fetch 全部桩掉，不连微信；HOME 指到临时目录，游标文件只写在那里。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ItemType, MessageType } from "../weixin/types.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const home = mkdtempSync(join(tmpdir(), "wechat-monitor-test-"));
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
process.env.HOME = home;
process.env.USERPROFILE = home;
// monitor.js 用不带参数的 "./auth.js"，STATE_DIR 在第一次加载时按 HOME 算出来
const auth = await import("../weixin/auth.js");
const { createMonitor } = await import(`../weixin/monitor.js?boundary=${Date.now()}`);
const stateDir = auth.STATE_DIR;
const rel = relative(home, stateDir);
// auth.js 若已被别的测试按真实 HOME 加载过，就不跑这些用例，免得往真实家目录写游标
const isolated = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);

test.after(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  rmSync(home, { recursive: true, force: true });
});

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/**
 * 依次返回 responses 里的每一轮；最后一轮返回后停掉监听器。
 * 轮询失败后的退避等待（300ms / 3s）压成 0，长轮询 38s 的超时计时器保留原样（每轮 finally 会清掉）。
 */
async function runMonitor(responses, onMessage, { token = "fixture-token" } = {}) {
  const requests = [];
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const realError = console.error;
  const realWarn = console.warn;
  const realLog = console.log;
  const errors = [];
  let monitor;
  let index = 0;
  globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms >= 38000 ? ms : 0, ...args);
  console.error = (...args) => errors.push(args.join(" "));
  console.warn = () => {};
  console.log = () => {};
  globalThis.fetch = async (url, init = {}) => {
    requests.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    const next = responses[index++];
    if (index >= responses.length) monitor.stop();
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next() : next;
  };
  try {
    monitor = createMonitor(token, onMessage);
    await monitor.start();
  } finally {
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realSetTimeout;
    console.error = realError;
    console.warn = realWarn;
    console.log = realLog;
  }
  return { requests, errors };
}

test("the monitor's state dir resolves under the temporary HOME (no writes to the real home)", () => {
  // 仓库里没有别的测试按真实 HOME 加载 weixin/auth.js；若以后有了，这条会先红，提醒改成带参数导入
  assert.equal(isolated, true, `STATE_DIR=${stateDir} is not under ${home}`);
});

const userMsg = (id, text, extra = {}) => ({
  message_type: MessageType.USER,
  from_user_id: "owner@im.wechat",
  context_token: `ctx-${id}`,
  item_list: [{ type: ItemType.TEXT, text_item: { text } }],
  id,
  ...extra,
});

test("only USER messages are delivered; bot echoes, unknown, missing, or string-typed message_type are skipped", async () => {
  if (!isolated) return;
  const seen = [];
  await runMonitor([
    jsonResponse({
      msgs: [
        userMsg("u1", "hello"),
        { ...userMsg("b1", "bot echo"), message_type: MessageType.BOT },
        { ...userMsg("x1", "unknown"), message_type: 99 },
        { ...userMsg("x2", "missing"), message_type: undefined },
        { ...userMsg("x3", "string"), message_type: "1" },
        { id: "bare" },
        userMsg("u2", "world"),
      ],
    }),
  ], async (msg) => { seen.push(msg.id); });
  assert.deepEqual(seen, ["u1", "u2"]);
});

test("a USER message with missing sender, item_list, or context is still handed to onMessage unchanged (the bridge decides)", async () => {
  if (!isolated) return;
  const seen = [];
  const odd = { message_type: MessageType.USER };
  await runMonitor([jsonResponse({ msgs: [odd] })], async (msg) => { seen.push(msg); });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], odd);
});

test("an onMessage that throws does not drop the rest of the batch or stop polling", async () => {
  if (!isolated) return;
  const seen = [];
  const { requests, errors } = await runMonitor([
    jsonResponse({ msgs: [userMsg("a", "1"), userMsg("boom", "2"), userMsg("c", "3")] }),
    jsonResponse({ msgs: [userMsg("d", "4")] }),
  ], async (msg) => {
    seen.push(msg.id);
    if (msg.id === "boom") throw new Error("handler exploded");
  });
  assert.deepEqual(seen, ["a", "boom", "c", "d"]);
  assert.equal(requests.length, 2);
  assert.ok(errors.some((line) => line.includes("handler exploded")));
});

test("empty, msgs-less, or msgs:null responses deliver nothing and keep polling", async () => {
  if (!isolated) return;
  const seen = [];
  const { requests } = await runMonitor([
    jsonResponse({}),
    jsonResponse({ msgs: null }),
    jsonResponse({ msgs: [] }),
    jsonResponse({ msgs: [userMsg("late", "ok")] }),
  ], async (msg) => { seen.push(msg.id); });
  assert.equal(requests.length, 4);
  assert.deepEqual(seen, ["late"]);
});

test("HTTP errors and network failures back off and retry without delivering anything or moving the cursor", async () => {
  if (!isolated) return;
  const seen = [];
  const { requests } = await runMonitor([
    jsonResponse({ get_updates_buf: "cursor-1", msgs: [] }),
    jsonResponse({ errmsg: "server sad" }, 500),
    new Error("ECONNRESET"),
    jsonResponse({ msgs: [userMsg("after", "ok")] }),
  ], async (msg) => { seen.push(msg.id); });
  assert.equal(requests.length, 4);
  assert.deepEqual(requests.slice(1).map((r) => r.body.get_updates_buf), ["cursor-1", "cursor-1", "cursor-1"]);
  assert.deepEqual(seen, ["after"]);
});

test("the sync cursor is sent back, persisted privately under the state dir, and reloaded by a new monitor", async () => {
  if (!isolated) return;
  const { requests } = await runMonitor([
    jsonResponse({ get_updates_buf: "cursor-A", msgs: [] }),
    jsonResponse({ msgs: [] }),
    jsonResponse({ get_updates_buf: "cursor-B" }),
  ], async () => {});
  assert.equal(requests[1].body.get_updates_buf, "cursor-A");
  assert.equal(requests[2].body.get_updates_buf, "cursor-A");
  assert.equal(requests[0].headers.Authorization, "Bearer fixture-token");
  const saved = JSON.parse(readFileSync(join(stateDir, "sync-buf.json"), "utf8"));
  assert.equal(saved.buf, "cursor-B");

  const next = await runMonitor([jsonResponse({})], async () => {});
  assert.equal(next.requests[0].body.get_updates_buf, "cursor-B");
});

test("a very long text message is delivered whole (the monitor does not truncate or split input)", async () => {
  if (!isolated) return;
  const long = "长".repeat(200_000);
  let got = null;
  await runMonitor([jsonResponse({ msgs: [userMsg("long", long)] })], async (msg) => { got = msg; });
  assert.equal(got.item_list[0].text_item.text.length, 200_000);
});

test("a symlink planted at the cursor file makes the monitor refuse to start instead of reading through it", () => {
  if (!isolated || process.platform === "win32") return;
  const cursor = join(stateDir, "sync-buf.json");
  const outside = join(home, "outside.json");
  writeFileSync(outside, JSON.stringify({ buf: "attacker-cursor" }));
  rmSync(cursor, { force: true });
  mkdirSync(stateDir, { recursive: true });
  symlinkSync(outside, cursor);
  try {
    assert.throws(() => createMonitor("fixture-token", async () => {}), /symbolic link/);
  } finally {
    rmSync(cursor, { force: true });
  }
});

// bridge.js 不能 import（顶层会连微信、读 token），这里从源码里取出 extractText 单独测。
function loadExtractText() {
  const source = readFileSync(join(repoRoot, "bridge.js"), "utf8");
  const start = source.indexOf("function extractText(msg)");
  assert.ok(start >= 0, "extractText not found in bridge.js");
  // Windows 上 checkout 出来是 CRLF，函数结尾按 \r?\n}\r?\n 找
  const tail = /\r?\n\}\r?\n/.exec(source.slice(start));
  assert.ok(tail, "end of extractText not found");
  const body = source.slice(start, start + tail.index + tail[0].length);
  // eslint-disable-next-line no-new-func
  return new Function("ItemType", `${body}\nreturn extractText;`)(ItemType);
}

test("bridge extractText tolerates missing or odd item lists and returns trimmed text from the first TEXT item", () => {
  const extractText = loadExtractText();
  assert.equal(extractText({}), "");
  assert.equal(extractText({ item_list: null }), "");
  assert.equal(extractText({ item_list: [] }), "");
  assert.equal(extractText({ item_list: [{ type: ItemType.TEXT }] }), "");
  assert.equal(extractText({ item_list: [{ type: ItemType.TEXT, text_item: {} }] }), "");
  assert.equal(extractText({ item_list: [{ type: ItemType.TEXT, text_item: { text: "" } }] }), "");
  assert.equal(extractText({ item_list: [{ type: ItemType.TEXT, text_item: { text: "  \n\t " } }] }), "");
  assert.equal(extractText({ item_list: [{ type: 999, text_item: { text: "unknown type" } }] }), "");
  assert.equal(
    extractText({ item_list: [{ type: ItemType.IMAGE }, { type: ItemType.TEXT, text_item: { text: "  /help  " } }] }),
    "/help",
  );
  const long = `  ${"x".repeat(100_000)}  `;
  assert.equal(extractText({ item_list: [{ type: ItemType.TEXT, text_item: { text: long } }] }).length, 100_000);
});

// PR #14 疑似 bug 第 4 条：同一批里夹着 null / 非对象条目时，坏条目跳过，后面的消息照常投递。
test("a null or non-object entry in a batch is skipped and later messages in the same batch are still delivered", async () => {
  if (!isolated) return;
  const seen = [];
  const { requests } = await runMonitor([
    jsonResponse({ get_updates_buf: "cursor-after-bad-batch", msgs: [userMsg("a", "1"), null, 42, "str", userMsg("c", "3")] }),
    jsonResponse({ msgs: [userMsg("d", "4")] }),
  ], async (msg) => { seen.push(msg.id); });
  assert.deepEqual(seen, ["a", "c", "d"]);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].body.get_updates_buf, "cursor-after-bad-batch");
});
