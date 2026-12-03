// 一轮对话结束时：流式执行抛错怎么算、最后记什么任务状态、给用户回什么（从 bridge.js 抽出，便于单独测试）

/**
 * 流式执行抛出的错误 → 本轮结果
 * 中断（/cancel、空闲超时）记为 cancelled：用户已经收到「已发送中断信号」或超时提示，不再算成功、也不再补一句「无输出」
 * @returns {{ text: string, success: boolean, cancelled: boolean }}
 */
export function streamErrorResult(err) {
  if (err?.name === "AbortError" || err?.message?.includes("aborted")) {
    return { text: "", success: true, cancelled: true };
  }
  return { text: `SDK 错误: ${err?.message}`, success: false, cancelled: false };
}

/**
 * 本轮结果 → 任务状态与回复方式
 * reply: "none" 不再发；"error" 发错误；"text" 发结果正文；"empty" 发「X 无输出。」
 * @returns {{ status: "cancelled"|"completed"|"failed", reply: "none"|"error"|"text"|"empty" }}
 */
export function finalOutcome({ success, text, cancelled = false }) {
  if (cancelled) return { status: "cancelled", reply: "none" };
  if (!success) return { status: "failed", reply: "error" };
  if (text) return { status: "completed", reply: "text" };
  return { status: "completed", reply: "empty" };
}
