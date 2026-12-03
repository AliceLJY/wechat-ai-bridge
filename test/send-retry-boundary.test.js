// 边界：发送重试用尽、不可重试错误、429 retry_after、长文本分段。
// 不连网：替换 globalThis.fetch；不真睡：替换 globalThis.setTimeout 只记录延迟。
import assert from "node:assert/strict";
import test from "node:test";
import { classifyError, withRetry } from "../send-retry.js";
import { MAX_TEXT_LENGTH, sendFile, sendImage, sendLongText, sendText } from "../weixin/send.js";

async function withInstantTimers(fn) {
  const realSetTimeout = globalThis.setTimeout;
  const realWarn = console.warn;
  const delays = [];
  globalThis.setTimeout = (cb, ms, ...args) => {
    delays.push(ms);
    return realSetTimeout(cb, 0, ...args);
  };
  console.warn = () => {};
  try {
    return await fn(delays);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    console.warn = realWarn;
  }
}

async function withFetch(responder, fn) {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const call = { url: String(url), init, body: init.body ? JSON.parse(init.body) : null };
    calls.push(call);
    return responder(call, calls.length);
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = realFetch;
  }
}

function jsonResponse(status, body = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function httpError(status, message = `HTTP ${status}`) {
  const err = new Error(message);
  err.status = status;
  return err;
}

test("classifies status codes and messages the way the retry loop relies on", () => {
  assert.equal(classifyError(httpError(429)), "rate_limit");
  assert.equal(classifyError(new Error("Too Many Requests")), "rate_limit");
  assert.equal(classifyError(httpError(500)), "server_error");
  assert.equal(classifyError(httpError(503)), "server_error");
  assert.equal(classifyError(httpError(400, "Bad Request: can't parse entities")), "parse_error");
  assert.equal(classifyError(httpError(400)), "client_error");
  assert.equal(classifyError(httpError(401)), "client_error");
  assert.equal(classifyError(httpError(403)), "client_error");
  assert.equal(classifyError(new Error("fetch failed")), "network");
  // PR #14 第 10 条：抛出来的不是 Error 对象（undefined、null、字符串）说明是代码问题，不当网络错误重试
  assert.equal(classifyError(undefined), "unknown");
  assert.equal(classifyError(null), "unknown");
  assert.equal(classifyError("plain string"), "unknown");
});

test("retries are bounded: maxRetries+1 attempts, exponential backoff, then the last error is thrown", async () => {
  await withInstantTimers(async (delays) => {
    let attempts = 0;
    await assert.rejects(
      withRetry(async () => { attempts++; throw new Error(`ECONNRESET #${attempts}`); }),
      /ECONNRESET #4/,
    );
    assert.equal(attempts, 4);
    assert.equal(delays.length, 3, "no wait after the final attempt");
    for (const [i, base] of [1000, 2000, 4000].entries()) {
      assert.ok(delays[i] >= base && delays[i] < base + 500, `delay ${i} = ${delays[i]}`);
    }
  });
});

test("maxRetries: 0 means exactly one attempt and no waiting", async () => {
  await withInstantTimers(async (delays) => {
    let attempts = 0;
    await assert.rejects(withRetry(async () => { attempts++; throw httpError(503); }, { maxRetries: 0 }));
    assert.equal(attempts, 1);
    assert.deepEqual(delays, []);
  });
});

test("client errors (400/401/403/404) are thrown immediately without retry", async () => {
  await withInstantTimers(async (delays) => {
    for (const status of [400, 401, 403, 404]) {
      let attempts = 0;
      await assert.rejects(withRetry(async () => { attempts++; throw httpError(status); }), (err) => err.status === status);
      assert.equal(attempts, 1, `status ${status}`);
    }
    assert.deepEqual(delays, []);
  });
});

test("429 honours retry_after from parameters or message text", async () => {
  await withInstantTimers(async (delays) => {
    let attempts = 0;
    const result = await withRetry(async () => {
      attempts++;
      if (attempts === 1) throw Object.assign(httpError(429), { parameters: { retry_after: 3 } });
      if (attempts === 2) throw httpError(429, "Too Many Requests: retry after 2");
      return "sent";
    });
    assert.equal(result, "sent");
    assert.deepEqual(delays, [3200, 2200]);
  });
});

test("parse errors go straight to the fallback once, and fallback failures surface", async () => {
  await withInstantTimers(async (delays) => {
    let attempts = 0;
    let fallbacks = 0;
    const result = await withRetry(
      async () => { attempts++; throw httpError(400, "can't parse entities"); },
      { onParseFallback: async () => { fallbacks++; return "plain"; } },
    );
    assert.equal(result, "plain");
    assert.equal(attempts, 1);
    assert.equal(fallbacks, 1);

    await assert.rejects(
      withRetry(async () => { throw httpError(400, "can't parse entities"); }, {
        onParseFallback: async () => { throw new Error("fallback broke"); },
      }),
      /fallback broke/,
    );
    attempts = 0;
    await assert.rejects(withRetry(async () => { attempts++; throw httpError(400, "can't parse entities"); }));
    assert.equal(attempts, 1, "no fallback → parse error is not retried");
    assert.deepEqual(delays, []);
  });
});

test("sendText retries a 5xx from iLink and resends the same recipient, text, and context token", async () => {
  await withInstantTimers(async () => {
    await withFetch((call, n) => (n === 1 ? new Response("busy", { status: 502 }) : jsonResponse(200, { ret: 0 })), async (calls) => {
      const resp = await sendText("bot-token", "friend@im.wechat", "hello", "ctx-1");
      assert.deepEqual(resp, { ret: 0 });
      assert.equal(calls.length, 2);
      for (const call of calls) {
        assert.match(call.url, /\/ilink\/bot\/sendmessage$/);
        assert.equal(call.init.method, "POST");
        assert.equal(call.init.headers.Authorization, "Bearer bot-token");
        assert.equal(call.body.msg.to_user_id, "friend@im.wechat");
        assert.equal(call.body.msg.context_token, "ctx-1");
        assert.deepEqual(call.body.msg.item_list, [{ type: 1, text_item: { text: "hello" } }]);
      }
    });
  });
});

test("sendText gives up on a 4xx after one request and exposes the status", async () => {
  await withInstantTimers(async () => {
    await withFetch(() => new Response("nope", { status: 403 }), async (calls) => {
      await assert.rejects(sendText("t", "friend@im.wechat", "hi", "c"), (err) => err.status === 403);
      assert.equal(calls.length, 1);
    });
  });
});

test("sendText stops after 4 attempts when iLink keeps failing", async () => {
  await withInstantTimers(async () => {
    await withFetch(() => new Response("down", { status: 500 }), async (calls) => {
      await assert.rejects(sendText("t", "friend@im.wechat", "hi", "c"), (err) => err.status === 500);
      assert.equal(calls.length, 4);
    });
  });
});

test("sendLongText splits very long text into bounded chunks without losing content", async () => {
  await withFetch(() => jsonResponse(200, {}), async (calls) => {
    const paragraphs = Array.from({ length: 30 }, (_, i) => `段落${i} ${"字".repeat(300)}`);
    const text = paragraphs.join("\n\n");
    await sendLongText("t", "friend@im.wechat", text, "c");
    const chunks = calls.map((c) => c.body.msg.item_list[0].text_item.text);
    assert.ok(chunks.length > 1);
    for (const chunk of chunks) assert.ok(chunk.length <= MAX_TEXT_LENGTH, `chunk ${chunk.length}`);
    for (const p of paragraphs) assert.ok(chunks.some((c) => c.includes(p)), `lost ${p.slice(0, 8)}`);
  });
});

test("sendLongText hard-cuts a single line with no breaks and closes an open code fence per chunk", async () => {
  await withFetch(() => jsonResponse(200, {}), async (calls) => {
    const text = `\`\`\`js\n${"x".repeat(MAX_TEXT_LENGTH * 2)}\n\`\`\``;
    await sendLongText("t", "friend@im.wechat", text, "c");
    const chunks = calls.map((c) => c.body.msg.item_list[0].text_item.text);
    assert.ok(chunks.length >= 2);
    assert.equal((chunks.join("").match(/x/g) || []).length, MAX_TEXT_LENGTH * 2, "no characters lost");
    const firstFences = (chunks[0].match(/^```/gm) || []).length;
    assert.equal(firstFences % 2, 0, "first chunk must close its fence");
    assert.ok(chunks.every((c) => c.length <= MAX_TEXT_LENGTH + 4));
  });
});

// PR #14 疑似 bug 第 9 条：一条消息的几次重试要共用同一个 client_id，服务端才能去重；不同消息的 client_id 不同。
test("retries of one message reuse the same client_id; separate messages get different ones", async () => {
  await withInstantTimers(async () => {
    await withFetch((call, n) => (n <= 2 ? new Response("busy", { status: 502 }) : jsonResponse(200, { ret: 0 })), async (calls) => {
      await sendText("t", "friend@im.wechat", "hello", "c");
      assert.equal(calls.length, 3);
      const ids = calls.map((c) => c.body.msg.client_id);
      assert.match(ids[0], /^wab-/);
      assert.deepEqual(ids, [ids[0], ids[0], ids[0]], "all attempts of one message share a client_id");
      await sendText("t", "friend@im.wechat", "second message", "c");
      assert.notEqual(calls[3].body.msg.client_id, ids[0], "a new message gets a new client_id");
    });
  });
});

test("sendImage and sendFile also keep one client_id across their retries", async () => {
  const ref = { encrypt_query_param: "q", aes_key: "0123456789abcdef", file_size: 3, file_name: "a.txt" };
  for (const send of [sendImage, sendFile]) {
    await withInstantTimers(async () => {
      await withFetch((call, n) => (n === 1 ? new Response("busy", { status: 503 }) : jsonResponse(200, { ret: 0 })), async (calls) => {
        await send("t", "friend@im.wechat", "c", ref);
        assert.equal(calls.length, 2, send.name);
        assert.equal(calls[0].body.msg.client_id, calls[1].body.msg.client_id, send.name);
      });
    });
  }
});

// PR #14 疑似 bug 第 10 条：代码 bug（TypeError、ReferenceError 等）不重试；真正的网络错误照旧重试。
test("programming errors are not retried, while real network failures from Node and Bun still are", async () => {
  assert.equal(classifyError(new TypeError("Cannot read properties of undefined (reading 'x')")), "unknown");
  assert.equal(classifyError(new ReferenceError("foo is not defined")), "unknown");
  assert.equal(classifyError(new SyntaxError("Unexpected token < in JSON at position 0")), "unknown");
  assert.equal(classifyError(new RangeError("Invalid array length")), "unknown");
  assert.equal(classifyError(Object.assign(new TypeError("The \"url\" argument must be of type string"), { code: "ERR_INVALID_ARG_TYPE" })), "unknown");

  assert.equal(classifyError(new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) })), "network");
  assert.equal(classifyError(Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code: "ConnectionRefused" })), "network");
  assert.equal(classifyError(Object.assign(new Error("The socket connection was closed unexpectedly."), { code: "ECONNRESET" })), "network");
  assert.equal(classifyError(new Error("something the stack did not label")), "network", "a plain Error with an unrecognised message keeps the old retryable default");

  await withInstantTimers(async (delays) => {
    let attempts = 0;
    await assert.rejects(withRetry(async () => { attempts++; throw new TypeError("x is not a function"); }), TypeError);
    assert.equal(attempts, 1);
    assert.deepEqual(delays, []);
  });
});

// PR #14 疑似 bug 第 10 条：retry_after 要封顶，服务端（或报错文本）给个离谱的数不能让这个 chat 卡上一天。
test("retry_after is capped at 60 seconds, from parameters or message text, and junk values fall back to backoff", async () => {
  await withInstantTimers(async (delays) => {
    let attempts = 0;
    const result = await withRetry(async () => {
      attempts++;
      if (attempts === 1) throw httpError(429, "Too Many Requests: retry after 99999");
      if (attempts === 2) throw Object.assign(httpError(429), { parameters: { retry_after: 99999 } });
      if (attempts === 3) throw Object.assign(httpError(429), { parameters: { retry_after: -5 } });
      return "sent";
    });
    assert.equal(result, "sent");
    assert.equal(delays[0], 60200);
    assert.equal(delays[1], 60200);
    assert.ok(delays[2] >= 4000 && delays[2] < 4500, `junk retry_after falls back to backoff, got ${delays[2]}`);
  });
});
