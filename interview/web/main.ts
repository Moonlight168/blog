import { createApp } from "vue";
import App from "./App.vue";
import { router } from "./router";
import "./styles.css";

const splashStartedAt = performance.now();

createApp(App).use(router).mount("#app");

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      // 安装失败不影响页面本身，例如非安全上下文或证书不受信任时
    });
  });
}

/**
 * 路由是懒加载的，首次点导航要等分包下载，手机上体感像「点了没反应」。
 * 首屏渲染完成后在空闲时间把其余页面分包预取回来，之后切换就是本地的。
 */
const ROUTE_CHUNKS: Array<() => Promise<unknown>> = [
  () => import("./pages/ResumeEditor.vue"),
  () => import("./pages/SelfIntro.vue"),
  () => import("./pages/InterviewHistory.vue"),
  () => import("./pages/InterviewHistoryDetail.vue"),
  () => import("./pages/MyProjects.vue"),
  () => import("./pages/HourlyWage.vue"),
  () => import("./pages/RealInterviewDetail.vue"),
  () => import("./pages/Review.vue"),
  () => import("./pages/RetrievalPreview.vue"),
];

function prefetchRouteChunks(): void {
  for (const load of ROUTE_CHUNKS) load().catch(() => undefined);
}

if (typeof window.requestIdleCallback === "function") {
  window.requestIdleCallback(prefetchRouteChunks, { timeout: 4000 });
} else {
  window.setTimeout(prefetchRouteChunks, 1500);
}

// 用户一旦伸手点导航就立刻预取，别等空闲队列
document.addEventListener(
  "pointerdown",
  (event) => {
    if ((event.target as HTMLElement | null)?.closest("nav a")) prefetchRouteChunks();
  },
  { passive: true }
);

/** 启动页至少停留 600ms，避免一闪而过；淡出后移除节点 */
const SPLASH_MIN_VISIBLE_MS = 600;
function hideSplash(): void {
  const splash = document.getElementById("splash");
  if (!splash) return;
  const wait = Math.max(0, SPLASH_MIN_VISIBLE_MS - (performance.now() - splashStartedAt));
  window.setTimeout(() => {
    splash.classList.add("splash-hide");
    window.setTimeout(() => splash.remove(), 400);
  }, wait);
}
requestAnimationFrame(() => requestAnimationFrame(hideSplash));

/** 检测到服务器上的入口脚本变了，说明有新版本 */
const VERSION_CHECK_INTERVAL_MS = 5 * 60 * 1000;
let updateNotified = false;

function currentEntryScript(): string | null {
  const script = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/index-"]');
  return script?.getAttribute("src") ?? null;
}

function showUpdateBanner(): void {
  if (updateNotified) return;
  updateNotified = true;
  const banner = document.createElement("div");
  banner.className = "app-update";
  banner.innerHTML = '<span>有新版本可用</span><button type="button">立即刷新</button>';
  banner.querySelector("button")?.addEventListener("click", () => window.location.reload());
  document.body.appendChild(banner);
}

async function checkVersion(): Promise<void> {
  if (updateNotified) return;
  try {
    const response = await fetch("/", { cache: "no-store" });
    const html = await response.text();
    const latest = html.match(/src="(\/assets\/index-[^"]+\.js)"/)?.[1] ?? null;
    const current = currentEntryScript();
    if (latest && current && latest !== current) showUpdateBanner();
  } catch {
    // 离线或网络异常时忽略，下次可见性变化再试
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void checkVersion();
});
window.setInterval(() => void checkVersion(), VERSION_CHECK_INTERVAL_MS);
