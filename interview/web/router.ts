import { createRouter, createWebHistory } from "vue-router";

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: "/", component: () => import("./pages/InterviewWorkspace.vue") },
    { path: "/resume", component: () => import("./pages/ResumeEditor.vue") },
    { path: "/self-intro", component: () => import("./pages/SelfIntro.vue") },
    { path: "/history", component: () => import("./pages/InterviewHistory.vue") },
    { path: "/history/:id", component: () => import("./pages/InterviewHistoryDetail.vue") },
    { path: "/projects", component: () => import("./pages/MyProjects.vue") },
    { path: "/hourly-wage", component: () => import("./pages/HourlyWage.vue") },
    { path: "/tips", component: () => import("./pages/InterviewTips.vue") },
    { path: "/real-interview/:id", component: () => import("./pages/RealInterviewDetail.vue") },
    { path: "/review", component: () => import("./pages/Review.vue") },
    { path: "/retrieval", component: () => import("./pages/RetrievalPreview.vue") },
  ],
});

/**
 * 每次部署都会换掉分包文件名。还开着旧页面时点导航，浏览器会去要一个已经不存在的
 * 分包，动态导入失败，表现就是「点了导航，内容区一片空白」。
 *
 * 这里自动整页刷新一次去拿新的入口脚本；用 sessionStorage 打标记，避免刷新后仍失败时无限循环。
 */
const CHUNK_RELOAD_KEY = "chunk-reload-once";
const CHUNK_LOAD_FAILED = /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i;

router.onError((error) => {
  if (!CHUNK_LOAD_FAILED.test(String((error as Error)?.message ?? ""))) return;
  if (sessionStorage.getItem(CHUNK_RELOAD_KEY)) return;
  sessionStorage.setItem(CHUNK_RELOAD_KEY, "1");
  window.location.reload();
});

window.addEventListener("load", () => sessionStorage.removeItem(CHUNK_RELOAD_KEY));
