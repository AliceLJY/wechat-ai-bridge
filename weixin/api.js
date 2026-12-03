// iLink HTTP API 封装
// 所有 API 调用的底层 HTTP 客户端

import { randomBytes } from "crypto";

const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
const CHANNEL_VERSION = "1.0.2";

/**
 * 生成 iLink 请求 headers
 * @param {string} token - bot_token（登录后获得）
 */
function makeHeaders(token) {
  // X-WECHAT-UIN: 每次随机 uint32 的 base64，防重放
  const uin = Buffer.from(String(randomBytes(4).readUInt32BE(0))).toString("base64");
  const headers = {
    "Content-Type": "application/json",
    "AuthorizationType": "ilink_bot_token",
    "X-WECHAT-UIN": uin,
  };
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  return headers;
}

/**
 * 通用 GET 请求
 */
export async function iLinkGet(path, token, baseUrl = DEFAULT_BASE_URL, options = {}) {
  const url = `${baseUrl}${path}`;
  const resp = await fetch(url, { headers: makeHeaders(token), signal: options.signal });
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`iLink GET ${path} ${resp.status}: ${body.slice(0, 300)}`);
  }
  return resp.json();
}

/**
 * 通用 POST 请求
 */
export async function iLinkPost(path, body, token, baseUrl = DEFAULT_BASE_URL, options = {}) {
  const url = `${baseUrl}${path}`;
  let resp;
  try {
    resp = await fetch(url, {
      method: "POST",
      headers: makeHeaders(token),
      body: JSON.stringify(body),
      signal: options.signal,
    });
  } catch (err) {
    // fetch 本身抛错 = 请求没发出去或没收到响应（连接被拒/重置、DNS、超时）：标成网络错误，send-retry 据此重试。
    // 调用方自己中断（monitor 长轮询超时）和 URL 写错不算。Node 与 Bun 的这类错误都是 TypeError，只能在这里分辨。
    const code = err?.code ?? err?.cause?.code;
    if (err && typeof err === "object" && !options.signal?.aborted && code !== "ERR_INVALID_URL") err.isNetworkError = true;
    throw err;
  }
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    const err = new Error(`iLink POST ${path} ${resp.status}: ${text.slice(0, 300)}`);
    err.status = resp.status;
    throw err;
  }
  try {
    return await resp.json();
  } catch (err) {
    // 已收到 200、读响应体失败（中途断开、不是 JSON）：服务端可能已经处理了，不重试，免得同一条消息发两次
    if (err && typeof err === "object") err.responseIncomplete = true;
    throw err;
  }
}

/**
 * 上传文件到 CDN（PUT 预签名 URL）
 */
export async function cdnUpload(uploadUrl, encryptedBuffer) {
  const resp = await fetch(uploadUrl, {
    method: "PUT",
    body: encryptedBuffer,
  });
  if (!resp.ok) {
    throw new Error(`CDN upload failed: ${resp.status}`);
  }
}

export { DEFAULT_BASE_URL, CHANNEL_VERSION };
