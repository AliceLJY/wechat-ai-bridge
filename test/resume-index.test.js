// /resume <参数>：只有整段是数字才当 /sessions 列表序号，其余一律当会话 ID。
// bridge.js 顶层会连微信、读 token，无法 import；照 extractText 的写法从源码取出 parseResumeIndex 单独测。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

function loadParseResumeIndex() {
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "bridge.js"), "utf8");
  const start = source.indexOf("function parseResumeIndex(arg)");
  assert.ok(start >= 0, "parseResumeIndex not found in bridge.js");
  const tail = /\r?\n\}\r?\n/.exec(source.slice(start));
  const body = source.slice(start, start + tail.index + tail[0].length);
  // eslint-disable-next-line no-new-func
  return new Function(`${body}\nreturn parseResumeIndex;`)();
}

test("/resume treats only an all-digit argument as a list index", () => {
  const parseResumeIndex = loadParseResumeIndex();
  assert.equal(parseResumeIndex("3"), 3);
  assert.equal(parseResumeIndex("12"), 12);
  assert.equal(parseResumeIndex("0"), 0);
});

test("/resume keeps digit-leading session IDs as IDs (Claude UUIDv4, Codex UUIDv7)", () => {
  const parseResumeIndex = loadParseResumeIndex();
  for (const id of [
    "3f2a9c1e-0000-4000-8000-000000000000",
    "019a8b7c-1234-7abc-8def-000000000000",
    "01a23933-1234-7abc-8def-000000000000",
    "a1b2c3d4-0000-4000-8000-000000000000",
    "12abc",
    "3 ",
    "4.5",
    "-1",
    "３",
  ]) {
    assert.equal(parseResumeIndex(id), null, JSON.stringify(id));
  }
});
