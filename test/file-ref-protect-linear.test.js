// PR #14 疑似 bug 第 11 条：文件引用保护的正则在长串上是平方级（"a.".repeat(32000) 约 2 秒）。
// 改成线性扫描后，输出必须和原来的正则逐字相同：这里留一份原正则当参照，拿大量随机串逐条比对。
import assert from "node:assert/strict";
import test from "node:test";
import { protectFileReferences } from "../file-ref-protect.js";

// 原实现（a4aa596 的 file-ref-protect.js:27-28）一字不改搬过来，只当参照用
const EXTS = ["md", "go", "py", "pl", "sh", "am", "at", "be", "cc", "rs", "is", "io", "in", "me", "to", "do"];
const REFERENCE_RE = new RegExp(
  `(?<![:/\\w])([a-zA-Z0-9_][a-zA-Z0-9_.\\-/]*\\.(?:${EXTS.join("|")}))(?![a-zA-Z0-9_/])`,
  "gi",
);
const reference = (text) => text.replace(REFERENCE_RE, (m) => `\`${m}\``);

// 固定种子的伪随机数，失败可复现
function rng(seed) {
  let x = seed >>> 0;
  return () => {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    return x / 0x100000000;
  };
}

// 不含反引号、不会拼出 http(s)://（这两样走代码段 / URL 分支，不经过正则），其余都覆盖到
const PIECES = ["a", "Z", "0", "9", "_", ".", "-", "/", ":", " ", "\n", "中", "README", "main", "setup", "x",
  ".md", ".MD", ".py", ".Py", ".io", ".sh", ".to", ".do", ".mdx", ".pyc", ".tar", ".gz", "..", "./", "-.", "_.", "/.", ".cc/"];

test("the linear scanner wraps exactly what the original regex wrapped (20k random strings)", () => {
  const rand = rng(20261203);
  let compared = 0;
  for (let n = 0; n < 20000; n++) {
    const parts = 1 + Math.floor(rand() * 14);
    let text = "";
    for (let k = 0; k < parts; k++) text += PIECES[Math.floor(rand() * PIECES.length)];
    if (/https?:\/\//i.test(text)) continue;
    assert.equal(protectFileReferences(text), reference(text), JSON.stringify(text));
    compared++;
  }
  assert.ok(compared > 19000);
});

test("hand-picked cases keep their old output", () => {
  for (const text of [
    "see README.md and main.go",
    "path/to/setup.py, then ./run.sh",
    "a.md.md.md",
    "README.md.bak",
    "x.mdx is not markdown",
    "dir.io/file.md",
    "C:README.md",
    "-a.md and _b.py",
    "foo/.md",
    "...md",
    "a.MD A.Md",
  ]) {
    assert.equal(protectFileReferences(text), reference(text), text);
  }
});

test("long dot/dash runs finish in linear time instead of seconds", () => {
  for (const text of ["a.".repeat(32000), "-a".repeat(32000), "a.b-".repeat(16000), `${"a.".repeat(32000)}md`]) {
    const started = performance.now();
    const out = protectFileReferences(text);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 500, `${JSON.stringify(text.slice(0, 8))}… took ${Math.round(elapsed)}ms`);
    assert.ok(out.length >= text.length);
  }
});
