/** 带 HTTP 状态码的错误，调用方需要区分「记录不存在」和「网络/服务异常」 */
export type ApiError = Error & { status?: number };

/** 只有本地开发才提示 npm run dev，线上用户不需要知道这个 */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
/** GET 遇到瞬时断连时等一会再试一次，覆盖服务重启、网络抖动的空窗 */
const GET_RETRY_DELAY_MS = 300;

function isLocalDev(): boolean {
  return typeof location !== "undefined" && LOCAL_HOSTS.has(location.hostname);
}

function isAbortError(error: unknown): boolean {
  return (error as { name?: string } | null)?.name === "AbortError";
}

function connectionError(): Error {
  // 浏览器断网和「后端没启动」都会走到这里，靠 navigator.onLine 区分一下，
  // 否则用户会对着「请确认 API 服务已启动」白折腾半天。
  const offline = typeof navigator !== "undefined" && navigator.onLine === false;
  if (offline) return new Error("当前设备网络不可用——请检查 Wi-Fi 或网线后重试");
  if (!isLocalDev()) return new Error("连不上服务器，请检查网络后重试");
  return new Error("连不上后端服务：请确认 API 服务已启动（npm run dev），或检查网络/代理");
}

function httpError(status: number, message?: string): ApiError {
  const error = new Error(message || `请求失败（${status}）`) as ApiError;
  error.status = status;
  return error;
}

export async function api<T>(url: string, options?: RequestInit): Promise<T> {
  const method = (options?.method ?? "GET").toUpperCase();
  const attempts = method === "GET" ? 2 : 1;
  let response: Response | undefined;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      response = await fetch(url, {
        ...options,
        headers: { "Content-Type": "application/json", ...(options?.headers || {}) },
      });
      break;
    } catch (error) {
      // 主动取消不是「连不上」，原样抛给调用方
      if (isAbortError(error)) throw error;
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, GET_RETRY_DELAY_MS));
        continue;
      }
      throw connectionError();
    }
  }
  if (!response) throw connectionError();

  // 代理在后端未启动时会返回空 body，直接 response.json() 会抛出难以理解的
  // “Unexpected end of JSON input”，所以这里先取文本再判断。
  const text = await response.text();
  if (!text) {
    if (response.ok) throw new Error("后端返回了空响应");
    const message = !isLocalDev()
      ? (response.status === 401
        ? "登录状态已失效，请刷新页面重新验证"
        : `服务暂时不可用（HTTP ${response.status}），请稍后重试`)
      : `后端无响应（HTTP ${response.status}），API 服务可能未启动或已崩溃——请重跑 npm run dev`;
    throw httpError(response.status, message);
  }

  let payload: { error?: string };
  try {
    payload = JSON.parse(text) as { error?: string };
  } catch {
    if (response.status >= 500) throw httpError(response.status, `服务暂时不可用（HTTP ${response.status}），请稍后重试`);
    throw httpError(response.status, `服务响应格式异常（HTTP ${response.status}），请稍后重试`);
  }

  if (!response.ok) throw httpError(response.status, payload.error);
  return payload as T;
}
