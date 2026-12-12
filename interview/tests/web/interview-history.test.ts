import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { compile, createSSRApp, defineComponent, h } from "vue";
import { parse } from "vue/compiler-sfc";
import { renderToString } from "vue/server-renderer";
import { durationLabel, resumeLabel, statLabel, timeLabel, topicLabel } from "../../web/lib/format.ts";

test("存在目标章节但未入库的作答仍显示再次归档按钮", async () => {
  const source = fs.readFileSync(new URL("../../web/pages/InterviewHistoryDetail.vue", import.meta.url), "utf8");
  const template = parse(source).descriptor.template!.content;
  const app = createSSRApp({
    render: compile(template),
    setup: () => ({
      loading: false, deleting: false, summary: "", refilingId: null,
      removeSession: () => {}, refile: () => {},
      durationLabel, resumeLabel, statLabel, timeLabel, topicLabel,
      renderMarkdown: (text: string) => text,
      detail: {
        session: { series: "Java", chapterPath: "Java/状态机.md", resumePath: "alice/resume.html", startedAt: "2026-01-01" },
        questionCount: 1, archivedCount: 0, averageScore: 60,
        attempts: [{ id: 1, questionTitle: "什么是状态机？", rawAnswer: "我的回答",
          evaluation: { score: 60, comment: "继续练习" }, sourcePath: "Java/状态机.md", historyUrl: null, knowledgeUrl: null }],
      },
    }),
  });
  // 只替换 UI 库外壳；条件渲染使用真实页面模板。
  for (const name of ["RouterLink", "NSpin", "NPopconfirm", "NButton"]) {
    app.component(name, defineComponent({ setup: (_, { slots }) => () => h(name === "NButton" ? "button" : "div", slots.default?.()) }));
  }
  const html = await renderToString(app);
  assert.match(html, /再次归档/);
  assert.match(html, /这题未进知识库/);
});

test("历史详情渲染追问记录", async () => {
  const source = fs.readFileSync(new URL("../../web/pages/InterviewHistoryDetail.vue", import.meta.url), "utf8");
  const template = parse(source).descriptor.template!.content;
  const app = createSSRApp({
    render: compile(template),
    setup: () => ({
      loading: false, deleting: false, summary: "", refilingId: null,
      removeSession: () => {}, refile: () => {},
      durationLabel, resumeLabel, statLabel, timeLabel, topicLabel,
      renderMarkdown: (text: string) => text,
      route: { params: { id: "1" } },
      detail: {
        session: { series: "Java", chapterPath: "Java/状态机.md", resumePath: "alice/resume.html", startedAt: "2026-01-01" },
        questionCount: 1, archivedCount: 1, averageScore: 80,
        attempts: [{ id: 1, questionTitle: "什么是幂等？", rawAnswer: "重复执行结果一致",
          evaluation: { score: 80, comment: "方向对" }, standardAnswer: "标准答案",
          sourcePath: "Java/状态机.md", historyUrl: null, knowledgeUrl: null,
          followups: [{ question: "幂等和可重复执行是一回事吗？", answer: "两者是包含关系。" }] }],
      },
    }),
  });
  for (const name of ["RouterLink", "NSpin", "NPopconfirm", "NButton"]) {
    app.component(name, defineComponent({ setup: (_, { slots }) => () => h(name === "NButton" ? "button" : "div", slots.default?.()) }));
  }
  const html = await renderToString(app);
  assert.match(html, /面试官点评/);
  assert.match(html, /追问记录（1 条）/);
  assert.match(html, /幂等和可重复执行是一回事吗？/);
  assert.match(html, /两者是包含关系。/);
  assert.match(html, /<details/);
});
