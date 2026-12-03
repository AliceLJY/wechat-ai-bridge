import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  AVAILABLE_EXECUTORS,
  bootstrapWorkspace,
  createBootstrapConfig,
  loadRuntimeConfig,
  summarizeRuntime,
  validateConfig,
} from "../config.js";
import { AVAILABLE_EXECUTORS as EXECUTOR_REGISTRY } from "../executor/interface.js";

function tempDirectory() {
  return mkdtempSync(join(tmpdir(), "wechat-config-test-"));
}

test("starter config requires an explicit non-empty allowedUserIds array", () => {
  const config = createBootstrapConfig("claude");
  const issues = validateConfig(config, { backend: "claude" });
  assert.ok(issues.some((issue) => issue.path === "shared.allowedUserIds"));

  config.shared.allowedUserIds = ["trusted-user"];
  assert.equal(
    validateConfig(config, { backend: "claude" }).some((issue) => issue.path === "shared.allowedUserIds"),
    false,
  );
});

test("config executor choices match implemented executors and reject local-agent", () => {
  assert.deepEqual(AVAILABLE_EXECUTORS, EXECUTOR_REGISTRY);
  assert.deepEqual(AVAILABLE_EXECUTORS, ["direct"]);

  const config = createBootstrapConfig("claude");
  config.shared.allowedUserIds = ["trusted-user"];
  config.shared.executor = "local-agent";
  const issue = validateConfig(config, { backend: "claude" })
    .find((entry) => entry.path === "shared.executor");
  assert.match(issue?.message || "", /direct/);
});

test("runtime config propagates the allowlist and repairs config mode without exposing IDs", () => {
  const root = tempDirectory();
  try {
    const configPath = join(root, "config.json");
    const config = createBootstrapConfig("claude");
    config.shared.cwd = root;
    config.shared.allowedUserIds = ["trusted-user"];
    writeFileSync(configPath, `${JSON.stringify(config)}\n`, { mode: 0o644 });
    if (process.platform !== "win32") chmodSync(configPath, 0o644);

    const runtime = loadRuntimeConfig({ backend: "claude", configPath });
    assert.equal(runtime.env.WECHAT_ALLOWED_USER_IDS, '["trusted-user"]');
    assert.equal(summarizeRuntime(runtime).env.WECHAT_ALLOWED_USER_IDS, "[1 configured]");
    if (process.platform !== "win32") assert.equal(statSync(configPath).mode & 0o777, 0o600);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bootstrap creates a private starter config without inventing a user ID", () => {
  const root = tempDirectory();
  try {
    const configPath = join(root, "config.json");
    const result = bootstrapWorkspace({ backend: "claude", configPath });
    const written = JSON.parse(readFileSync(result.configPath, "utf8"));
    assert.deepEqual(written.shared.allowedUserIds, []);
    if (process.platform !== "win32") {
      assert.equal(statSync(configPath).mode & 0o777, 0o600);
      assert.equal(statSync(result.filesDir).mode & 0o777, 0o700);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// PR #14 疑似 bug 第 12 条：check / start 读配置时就要指出限流参数写错，不能带着 NaN 启动。
test("runtime validation rejects non-numeric, zero, or negative rate-limit settings", async () => {
  const { validateResolvedEnv } = await import("../config.js");
  const root = tempDirectory();
  try {
    const base = { DEFAULT_BACKEND: "claude", CC_CWD: root, WECHAT_ALLOWED_USER_IDS: '["trusted-user"]' };
    const paths = (env) => validateResolvedEnv(env, { backend: "claude" }).map((i) => i.path);
    assert.deepEqual(paths({ ...base, RATE_LIMIT_MAX_REQUESTS: "10", RATE_LIMIT_WINDOW_MS: "60000" }), []);
    for (const bad of ["60s", "0", "-5", "1.5", "NaN", "abc"]) {
      assert.ok(paths({ ...base, RATE_LIMIT_WINDOW_MS: bad }).includes("RATE_LIMIT_WINDOW_MS"), `window ${bad}`);
      assert.ok(paths({ ...base, RATE_LIMIT_MAX_REQUESTS: bad }).includes("RATE_LIMIT_MAX_REQUESTS"), `max ${bad}`);
    }

    const configPath = join(root, "config.json");
    const config = createBootstrapConfig("claude");
    config.shared.cwd = root;
    config.shared.allowedUserIds = ["trusted-user"];
    config.shared.rateLimitWindowMs = "60s";
    writeFileSync(configPath, `${JSON.stringify(config)}\n`, { mode: 0o600 });
    assert.throws(() => loadRuntimeConfig({ backend: "claude", configPath }), /RATE_LIMIT_WINDOW_MS.*shared\.rateLimitWindowMs/s);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
