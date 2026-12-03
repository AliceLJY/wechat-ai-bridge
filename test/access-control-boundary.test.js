// 边界：谁能用这座桥。只测 access-control.js 与 config.js 的公开函数，不连网。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  ALLOWED_USER_IDS_ENV,
  createAllowedUserSet,
  isAllowedUserId,
  normalizeAllowedUserIds,
} from "../access-control.js";
import { validateConfig, validateResolvedEnv } from "../config.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("allowlist matches the exact from_user_id only (no trim, case fold, or Unicode folding on the sender side)", () => {
  const allowed = createAllowedUserSet(["owner@im.wechat"]);
  assert.equal(isAllowedUserId("owner@im.wechat", allowed), true);
  for (const lookalike of [
    " owner@im.wechat",
    "owner@im.wechat ",
    "owner@im.wechat\n",
    "OWNER@im.wechat",
    "owner@im.wechat​",       // zero-width space
    "ｏwner@im.wechat",             // full-width o (NFKC would fold it)
    "owner@im.wechat.evil",
    "owner",
  ]) {
    assert.equal(isAllowedUserId(lookalike, allowed), false, JSON.stringify(lookalike));
  }
});

test("missing, empty, or non-string sender IDs are rejected even if the allowlist is odd", () => {
  const allowed = createAllowedUserSet(["owner@im.wechat"]);
  for (const sender of [undefined, null, "", 0, 1, true, {}, [], ["owner@im.wechat"], { toString: () => "owner@im.wechat" }]) {
    assert.equal(isAllowedUserId(sender, allowed), false, String(sender));
  }
});

test("prototype-ish names are not implicitly allowed", () => {
  const allowed = createAllowedUserSet(["owner@im.wechat"]);
  for (const sender of ["__proto__", "constructor", "toString", "hasOwnProperty", "size"]) {
    assert.equal(isAllowedUserId(sender, allowed), false, sender);
  }
});

test("an allowlist that is not a Set fails closed (array, object, string, null)", () => {
  for (const notASet of [["owner"], { owner: true }, "owner", null, undefined, new Map([["owner", true]])]) {
    assert.equal(isAllowedUserId("owner", notASet), false);
  }
});

test("allowlist configured as empty in every shape refuses to start (fails closed)", () => {
  const shapes = [
    undefined, null, "", "   ", "\n", "[]", "[ ]", "null", "{}", '""', '"owner"', "0",
    '[""]', '["  "]', "[null]", "[1]", '[["owner"]]', '[{"id":"owner"}]',
    [], [""], ["   "], [null], [undefined], [0], [["owner"]], {}, { 0: "owner", length: 1 },
  ];
  for (const value of shapes) {
    assert.throws(
      () => normalizeAllowedUserIds(value, { source: "fixture" }),
      /fixture/,
      `accepted ${JSON.stringify(value)}`,
    );
  }
});

test("one bad entry rejects the whole list instead of silently dropping it", () => {
  assert.throws(() => normalizeAllowedUserIds(["owner", ""]), /\[1\]/);
  assert.throws(() => normalizeAllowedUserIds(["owner", 42]), /\[1\]/);
  assert.throws(() => normalizeAllowedUserIds('["owner", null]'), /\[1\]/);
});

test("the env var path fails closed when WECHAT_ALLOWED_USER_IDS is missing or empty", () => {
  for (const value of [undefined, "", "[]", "not-json"]) {
    const env = { DEFAULT_BACKEND: "claude", CC_CWD: root, [ALLOWED_USER_IDS_ENV]: value };
    if (value === undefined) delete env[ALLOWED_USER_IDS_ENV];
    const issues = validateResolvedEnv(env, { backend: "claude" });
    assert.ok(
      issues.some((issue) => issue.path === ALLOWED_USER_IDS_ENV),
      `no allowlist issue for ${JSON.stringify(value)}: ${JSON.stringify(issues)}`,
    );
  }
});

test("config validation reports an allowlist problem for missing, empty, or string-typed allowedUserIds", () => {
  const base = {
    shared: { cwd: root, executor: "direct" },
    backends: { claude: { enabled: true, sessionsDb: "claude.db", permissionMode: "default" } },
  };
  for (const allowedUserIds of [undefined, [], [""], '["owner"]', "owner", null]) {
    const config = structuredClone(base);
    if (allowedUserIds !== undefined) config.shared.allowedUserIds = allowedUserIds;
    const issues = validateConfig(config, { backend: "claude" });
    assert.ok(
      JSON.stringify(issues).includes("shared.allowedUserIds"),
      `no issue for allowedUserIds=${JSON.stringify(allowedUserIds)}`,
    );
  }
});

test("the bridge authorizes on msg.from_user_id, not on to_user_id, group, mention, or text fields", () => {
  // bridge.js 顶层会连微信、读 token，无法 import；这里只核对源码里授权用的字段。
  // 群里被别人艾特：发送者的 from_user_id 才决定能不能用，被艾特的人（或正文里写的 ID）不算。
  const source = readFileSync(join(root, "bridge.js"), "utf8");
  const start = source.indexOf("async function onMessage(msg)");
  const authz = source.indexOf("if (!isAllowedUserId(userId, ALLOWED_USER_IDS))", start);
  assert.ok(start >= 0 && authz > start, "onMessage authorization check is missing");
  const head = source.slice(start, authz);
  assert.match(head, /const userId = msg\?\.from_user_id;/);
  for (const field of ["to_user_id", "group", "mention", "at_user", "text_item"]) {
    assert.equal(head.includes(field), false, `authorization must not depend on ${field}`);
  }
  // 被拒后直接 return，不发任何回复（不向陌生人泄露桥的存在）
  const rejectBlock = source.slice(authz, source.indexOf("const contextToken", authz));
  assert.match(rejectBlock, /return;/);
  assert.equal(/sendText|weSendLong|submitAndWait/.test(rejectBlock), false);
});
