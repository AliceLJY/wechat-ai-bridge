// 边界：用户文字里的路径和文件名能不能逃出允许的目录。
// 只用临时目录，不碰真实 HOME；符号链接相关用例在 Windows 上跳过（在函数体内判断，Bun 不认 object 形式的 skip）。
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { createDirManager, switchChatDirectory } from "../dir-manager.js";
import { protectFileReferences } from "../file-ref-protect.js";
import {
  createInboundFileTarget,
  persistInboundFile,
  sanitizeInboundFilename,
} from "../inbound-files.js";
import { readOutboundFile } from "../outbound-files.js";

function tempRoot(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function withHome(home, fn) {
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    return fn();
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
  }
}

// ── dir-manager ──

test("/dir keeps each chat's working directory separate", () => {
  const root = tempRoot("wechat-dir-iso-");
  try {
    const a = join(root, "a");
    mkdirSync(a);
    const manager = createDirManager(root);
    assert.equal(switchChatDirectory(manager, 1, a).ok, true);
    assert.equal(manager.current(1), resolve(a));
    assert.equal(manager.current(2), root, "chat 2 must not inherit chat 1's /dir");
    assert.equal(manager.previous(2), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("/dir rejects missing paths, files, newline/NUL-laden names, and leaves state untouched", () => {
  const root = tempRoot("wechat-dir-bad-");
  try {
    const file = join(root, "plain.txt");
    writeFileSync(file, "x");
    const manager = createDirManager(root);
    for (const target of [
      join(root, "missing"),
      file,
      `${root}\n`,
      `${root}\nrm -rf /`,
      `${root}\u0000/etc`,
    ]) {
      const result = switchChatDirectory(manager, 7, target);
      assert.equal(result.ok, false, JSON.stringify(target));
      assert.equal(typeof result.message, "string");
      assert.equal(manager.current(7), root, `state changed after ${JSON.stringify(target)}`);
      assert.equal(manager.previous(7), null);
    }
    assert.deepEqual(manager.history(7), [root]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("/dir expands only a leading ~ or ~/ (not ~user, not ~ in the middle)", () => {
  const root = tempRoot("wechat-dir-home-");
  try {
    const home = join(root, "home");
    const inside = join(home, "proj");
    mkdirSync(inside, { recursive: true });
    const manager = createDirManager(root);
    withHome(home, () => {
      assert.equal(switchChatDirectory(manager, 1, "~/proj").current, resolve(inside));
      assert.equal(switchChatDirectory(manager, 1, "~").current, resolve(home));
      const other = switchChatDirectory(manager, 1, "~root-or-other-user");
      assert.equal(other.ok, false);
      assert.equal(manager.current(1), resolve(home));
      const middle = switchChatDirectory(manager, 1, join(root, "~"));
      assert.equal(middle.ok, false, "a literal ~ in the middle must not be expanded");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("/dir history is de-duplicated and capped at 10 entries", () => {
  const root = tempRoot("wechat-dir-hist-");
  try {
    const manager = createDirManager(root);
    const dirs = [];
    for (let i = 0; i < 14; i++) {
      const d = join(root, `d${i}`);
      mkdirSync(d);
      dirs.push(resolve(d));
      assert.equal(switchChatDirectory(manager, 1, d).ok, true);
    }
    // 回到一个旧目录：只保留一份，排在最前
    assert.equal(switchChatDirectory(manager, 1, dirs[10]).ok, true);
    const history = manager.history(1);
    assert.equal(history.length, 10);
    assert.equal(new Set(history).size, history.length);
    assert.equal(history[0], dirs[10]);
    assert.equal(history.includes(root), false, "oldest entry should have been evicted");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── inbound-files（微信发来的文件名）──

test("inbound names with control characters, CR/LF, tabs, and NUL become one safe component", () => {
  const cases = [
    ["a\r\nb.txt", "a__b.txt"],
    ["tab\there.txt", "tab_here.txt"],
    ["nul\u0000byte.txt", "nul_byte.txt"],
    ["del\u007f.txt", "del_.txt"],
    ["‮gnp.exe", "‮gnp.exe"], // RTL override is not a separator; stays one component
  ];
  for (const [input, expected] of cases) {
    const out = sanitizeInboundFilename(input);
    assert.equal(out, expected, JSON.stringify(input));
    assert.equal(/[\\/\u0000-\u001f]/.test(out), false);
  }
});

test("inbound names that normalize to dot-dot or separators cannot climb directories", () => {
  for (const input of [
    "‥",                 // two-dot leader → ".." under NFKC
    "‥／passwd",     // "‥／passwd"
    "＼＼server＼share＼x.txt", // full-width backslashes
    "....",
    " . . ",
    "/",
    "\\",
    "a/../../b.txt",
    "..%2F..%2Fetc%2Fpasswd",
  ]) {
    const out = sanitizeInboundFilename(input);
    assert.notEqual(out, "..");
    assert.notEqual(out, ".");
    assert.equal(/[\\/]/.test(out), false, `${JSON.stringify(input)} -> ${out}`);
    const root = resolve("fixture-files");
    const target = createInboundFileTarget(root, input, { uniqueId: "u" });
    assert.equal(dirname(target.path), root, `${JSON.stringify(input)} escaped to ${target.path}`);
  }
});

test("inbound long names keep surrogate pairs whole and stay within 240 chars stored", () => {
  const name = `${"😀".repeat(300)}.pdf`;
  const out = sanitizeInboundFilename(name);
  assert.ok(out.endsWith(".pdf"));
  assert.ok(out.length <= 180);
  assert.equal(/[\ud800-\udbff](?![\udc00-\udfff])/.test(out), false, "dangling high surrogate");
  const target = createInboundFileTarget(resolve("fixture-files"), name, { uniqueId: "x".repeat(500) });
  assert.ok(target.storedName.length <= 240);
});

test("inbound persistence never overwrites an existing file", () => {
  const root = tempRoot("wechat-inbound-wx-");
  try {
    const files = join(root, "files");
    const first = persistInboundFile(files, "report.txt", Buffer.from("original"), { uniqueId: "same" });
    assert.throws(
      () => persistInboundFile(files, "report.txt", Buffer.from("attacker"), { uniqueId: "same" }),
      /EEXIST|exists/i,
    );
    assert.equal(readFileSync(first.path, "utf8"), "original");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inbound persistence does not follow a symlink planted at the target name", () => {
  if (process.platform === "win32") return;
  const root = tempRoot("wechat-inbound-link-");
  try {
    const files = join(root, "files");
    mkdirSync(files, { mode: 0o700 });
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "keep me");
    symlinkSync(outside, join(files, "same-report.txt"));
    assert.throws(() => persistInboundFile(files, "report.txt", Buffer.from("payload"), { uniqueId: "same" }));
    assert.equal(readFileSync(outside, "utf8"), "keep me");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inbound persistence refuses a files directory that is itself a symlink", () => {
  if (process.platform === "win32") return;
  const root = tempRoot("wechat-inbound-dirlink-");
  try {
    const realOutside = join(root, "elsewhere");
    mkdirSync(realOutside);
    const files = join(root, "files");
    symlinkSync(realOutside, files, "dir");
    assert.throws(() => persistInboundFile(files, "report.txt", Buffer.from("payload"), { uniqueId: "u" }), /symbolic link/);
    assert.deepEqual(readdirSync(realOutside), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── outbound-files（AI 回复里提到的路径）──

function outboundFixture() {
  const root = tempRoot("wechat-outbound-edge-");
  const cwd = join(root, "cwd");
  const home = join(root, "home");
  mkdirSync(join(cwd, "sub"), { recursive: true });
  mkdirSync(home);
  writeFileSync(join(home, "notes.txt"), "home secret");
  writeFileSync(join(root, "outside.txt"), "outside");
  writeFileSync(join(cwd, "ok.txt"), "ok");
  return { root, cwd, home };
}

test("outbound rejects ~ and ~/ paths that resolve outside the chat cwd", () => {
  const f = outboundFixture();
  try {
    const opts = { cwd: f.cwd, homeDir: f.home };
    assert.deepEqual(readOutboundFile("~/notes.txt", opts), { ok: false, reason: "outside_cwd" });
    assert.deepEqual(readOutboundFile("~", opts), { ok: false, reason: "outside_cwd" });
    assert.deepEqual(readOutboundFile("~/../outside.txt", opts), { ok: false, reason: "outside_cwd" });
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("outbound rejects dot-dot climbs, the cwd itself, and absolute paths that only share a prefix", () => {
  const f = outboundFixture();
  try {
    mkdirSync(`${f.cwd}-evil`);
    writeFileSync(join(`${f.cwd}-evil`, "x.txt"), "prefix trick");
    const opts = { cwd: f.cwd, homeDir: f.home };
    for (const candidate of [
      "sub/../../outside.txt",
      "./sub/../../outside.txt",
      join(f.cwd, "..", "outside.txt"),
      `${f.cwd}-evil/x.txt`,
      f.cwd,
      ".",
    ]) {
      assert.equal(readOutboundFile(candidate, opts).reason, "outside_cwd", candidate);
    }
    assert.equal(readOutboundFile("sub/../ok.txt", opts).ok, true, "a climb that stays inside cwd is fine");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("outbound rejects CR, tab, and NUL inside a path segment before touching the disk", () => {
  const f = outboundFixture();
  try {
    for (const candidate of ["ok\r.txt", "o\tk.txt", "ok\u0000.txt", "sub\n/ok.txt"]) {
      assert.deepEqual(readOutboundFile(candidate, { cwd: f.cwd }), { ok: false, reason: "invalid_path" }, JSON.stringify(candidate));
    }
    // 仅首尾空白（含换行）会被 trim，指向的仍是 cwd 内的普通文件
    assert.equal(readOutboundFile("  ok.txt\n", { cwd: f.cwd }).ok, true);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("outbound sensitive-name policy is case- and camelCase-insensitive", () => {
  const f = outboundFixture();
  try {
    const cases = [
      "CONFIG.json",
      "Config.yaml",
      "apiKey.json",
      "API_KEY.txt",
      "clientSecret.json",
      "refreshToken.txt",
      "Secrets/report.pdf",
      "TOKENS/list.csv",
      "server.LOG",
    ];
    for (const rel of cases) {
      const path = join(f.cwd, rel);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "sensitive");
      assert.deepEqual(readOutboundFile(rel, { cwd: f.cwd }), { ok: false, reason: "sensitive_path" }, rel);
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("outbound refuses a file symlink in a subdirectory that points outside cwd", () => {
  if (process.platform === "win32") return;
  const f = outboundFixture();
  try {
    symlinkSync(join(f.home, "notes.txt"), join(f.cwd, "sub", "notes.txt"));
    assert.deepEqual(readOutboundFile("sub/notes.txt", { cwd: f.cwd }), { ok: false, reason: "symlink" });
    assert.equal(existsSync(join(f.home, "notes.txt")), true);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

// ── file-ref-protect（发回微信前的文本处理）──

test("file reference protection wraps bare names but leaves code spans and fences intact", () => {
  assert.equal(protectFileReferences("see README.md now"), "see `README.md` now");
  assert.equal(protectFileReferences("`main.go` and ```\nsetup.py\n```"), "`main.go` and ```\nsetup.py\n```");
  assert.equal(protectFileReferences("a\nb.md"), "a\n`b.md`");
  assert.equal(protectFileReferences("unbalanced ` tick.py"), "unbalanced ` `tick.py`");
  for (const empty of ["", null, undefined]) assert.equal(protectFileReferences(empty), empty);
});

test("file reference protection leaves URLs intact even when their path ends in a protected extension", () => {
  for (const url of [
    "https://github.com/AliceLJY/wechat-ai-bridge/blob/main/README.md",
    "https://x.com/a/setup.py",
    "http://example.io/install.sh",
    "https://example.com/docs/guide.md#install",
  ]) {
    assert.equal(protectFileReferences(url), url);
    assert.equal(protectFileReferences(`看这里 ${url} 然后跑 setup.py`), `看这里 ${url} 然后跑 \`setup.py\``);
  }
  assert.equal(protectFileReferences("open README.md or https://x.com/a/setup.py"), "open `README.md` or https://x.com/a/setup.py");
});

test("a URL ends at the first non-ASCII character, so file names after CJK text or punctuation are still protected", () => {
  assert.equal(
    protectFileReferences("https://github.com/a/b/README.md，然后看setup.py"),
    "https://github.com/a/b/README.md，然后看`setup.py`",
  );
  assert.equal(
    protectFileReferences("见 https://x.com/a/guide.md、setup.py"),
    "见 https://x.com/a/guide.md、`setup.py`",
  );
  assert.equal(
    protectFileReferences("（https://x.com/a/install.sh）再跑 main.py"),
    "（https://x.com/a/install.sh）再跑 `main.py`",
  );
});
