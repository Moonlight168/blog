import { EVENT, type StreamEvent } from "../../shared/events.ts";

/** fetch 在断网、连接被掐断时只抛 TypeError("Failed to fetch")，直接给用户看等于没说 */
const NETWORK_HINT = "网络连接中断（可能是服务刚更新或信号不稳），请重试一次";

function withNetworkHint(error: unknown): Error {
  if (error instanceof TypeError && /fetch|network/i.test(error.message)) return new Error(NETWORK_HINT);
  return error instanceof Error ? error : new Error(String(error));
}

export async function apiStream<T>(url: string, options: RequestInit, onEvent: (event: StreamEvent) => void): Promise<T> {
  try {
    return await consumeStream<T>(url, options, onEvent);
  } catch (error) {
    throw withNetworkHint(error);
  }
}

async function consumeStream<T>(url: string, options: RequestInit, onEvent: (event: StreamEvent) => void): Promise<T> {
  const response = await fetch(url, { ...options, headers: { "Content-Type": "application/json", Accept: "application/x-ndjson", ...(options.headers || {}) } });
  if (!response.ok || !response.body) {
    const raw = await response.text();
    let message = raw;
    try { message = JSON.parse(raw).error || raw; } catch { /* 非 JSON 错误保留原文 */ }
    throw new Error(message || `请求失败（${response.status}）`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let result: T | undefined;
  while (true) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      if (event.type === "error") throw new Error(event.error || "AI 处理失败");
      if (event.type === "result") result = event.data;
      // ping 是服务端保活用的空事件，到这里当普通事件转给调用方，它们不认识就忽略
      else onEvent(event);
    }
    if (done) break;
  }
  if (!result) throw new Error("AI 流式响应未返回最终结果");
  return result;
}
