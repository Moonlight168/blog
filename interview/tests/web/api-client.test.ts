import assert from "node:assert/strict";
import test from "node:test";

import { api } from "../../web/api/client.ts";

test("网关返回 502 HTML 时提示重试，不把 HTML 错误页显示给用户", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("<!DOCTYPE html><html>Bad gateway</html>", { status: 502, headers: { "Content-Type": "text/html" } });
  try {
    await assert.rejects(() => api("/test"), (error: Error) => {
      assert.match(error.message, /502.*重试/);
      assert.doesNotMatch(error.message, /DOCTYPE|<html>/);
      return true;
    });
  } finally { globalThis.fetch = originalFetch; }
});

test("GET 请求遇到瞬时断连会自动重试一次", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const data = await api<{ ok: boolean }>("/test");
    assert.equal(data.ok, true);
    assert.equal(calls, 2);
  } finally { globalThis.fetch = originalFetch; }
});

test("POST 遇到断连不重试，线上提示不出现 npm run dev", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new TypeError("Failed to fetch"); };
  try {
    await assert.rejects(() => api("/test", { method: "POST" }), (error: Error) => {
      assert.equal(calls, 1);
      assert.match(error.message, /连不上服务器/);
      assert.doesNotMatch(error.message, /npm run dev/);
      return true;
    });
  } finally { globalThis.fetch = originalFetch; }
});

test("主动取消时不重试也不伪装成连不上服务", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    const error = new Error("aborted");
    error.name = "AbortError";
    throw error;
  };
  try {
    await assert.rejects(() => api("/test"), /aborted/);
    assert.equal(calls, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test("HTTP 错误带状态码，调用方可以区分 404", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: "面试记录不存在" }), { status: 404 });
  try {
    await assert.rejects(() => api("/test"), (error: Error & { status?: number }) => {
      assert.equal(error.status, 404);
      assert.match(error.message, /面试记录不存在/);
      return true;
    });
  } finally { globalThis.fetch = originalFetch; }
});
