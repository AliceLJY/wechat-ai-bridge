// 工具审批回复的解析（从 bridge.js 抽出，便于单独测试）
// 返回 "allow" | "deny" | "always" | "yolo" | "cancel"
//   - 只有整条回复就是 1–4（前后空白可有）才选对应项；「1 等等」「4你先看看」不再被当成 1 / 4（4 = YOLO）
//   - /cancel 单独返回 "cancel"：审批按拒绝结束，同时交给命令处理真正中断任务
//   - 其余一律当拒绝（与原来一致）

const CHOICES = { 1: "allow", 2: "deny", 3: "always", 4: "yolo" };

export function parsePermissionReply(text) {
  const trimmed = String(text ?? "").trim();
  if (/^[1-4]$/.test(trimmed)) return CHOICES[trimmed];
  if (trimmed.split(/\s+/)[0].toLowerCase() === "/cancel") return "cancel";
  return "deny";
}
