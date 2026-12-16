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
