import { createApp } from "vue";
import App from "./App.vue";
import { router } from "./router";
import "./styles.css";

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
