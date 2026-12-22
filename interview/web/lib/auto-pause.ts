/**
 * 「离开页面自动暂停、回来自动继续」的跨组件状态。
 *
 * 切路由时旧页面卸载、请求还没落地，新页面立刻就挂载了；这些状态必须放在模块级，
 * 否则新实例看不到旧实例发出去的暂停请求，会把它当成「没暂停」直接清掉标记。
 */
const AUTO_PAUSED_KEY = "interview-auto-paused";

let pauseInFlight: Promise<void> | null = null;

/** 发起自动暂停前先落标记：回到页面要凭这个标记才知道这次暂停可以自动恢复 */
export function markAutoPaused(sessionId: string): void {
  localStorage.setItem(AUTO_PAUSED_KEY, sessionId);
}

export function isAutoPaused(sessionId: string): boolean {
  return localStorage.getItem(AUTO_PAUSED_KEY) === sessionId;
}

/** 恢复成功、或发现会话并未暂停时清掉标记；传 id 时只清属于该会话的标记 */
export function clearAutoPaused(sessionId?: string): void {
  if (!sessionId || localStorage.getItem(AUTO_PAUSED_KEY) === sessionId) {
    localStorage.removeItem(AUTO_PAUSED_KEY);
  }
}

/** 记下正在跑的自动暂停请求，供新挂载的页面等待它落地 */
export function trackAutoPause(task: Promise<void>): void {
  const tracked = task.finally(() => {
    if (pauseInFlight === tracked) pauseInFlight = null;
  });
  pauseInFlight = tracked;
}

/** 等离开页面时发出的自动暂停请求收尾；没有在跑的请求就直接返回 */
export async function waitForAutoPause(): Promise<void> {
  if (pauseInFlight) await pauseInFlight;
}
