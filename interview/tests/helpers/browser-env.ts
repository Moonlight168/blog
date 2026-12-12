/**
 * 浏览器环境的最小桩。
 *
 * 改稿、发消息这些函数会摸 `document`（前后台切换）和 `window.setTimeout`（防抖、滚动），
 * 在 Node 里直接跑就是 ReferenceError。这里只实现被真正用到的那几项 —— 测试不该
 * 假装成浏览器，需要布局、渲染的东西仍然不该出现在这些用例里。
 */
type Listener = () => void;

export function installBrowserEnv(): () => void {
  const listeners = new Set<Listener>();

  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      visibilityState: "visible" as const,
      addEventListener(type: string, handler: Listener) {
        if (type === "visibilitychange") listeners.add(handler);
      },
      removeEventListener(type: string, handler: Listener) {
        if (type === "visibilitychange") listeners.delete(handler);
      },
    },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { setTimeout, clearTimeout, setInterval, clearInterval },
  });

  return () => {
    Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(globalThis, "window");
  };
}
