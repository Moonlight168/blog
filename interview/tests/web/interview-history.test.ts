import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { compile, createSSRApp, defineComponent, h } from "vue";
import { parse } from "vue/compiler-sfc";
import { renderToString } from "vue/server-renderer";
import { durationLabel, resumeLabel, statLabel, timeLabel, timeRangeLabel, topicLabel } from "../../web/lib/format.ts";

test("面试时间区间省略重复日期，跨日和跨年保留结束日期", () => {
  const iso = (year: number, month: number, day: number, hour: number, minute: number) =>
    new Date(year, month - 1, day, hour, minute).toISOString();
  const start = iso(2026, 12, 22, 12, 15);
  assert.equal(timeRangeLabel(start, iso(2026, 12, 22, 13, 20)), "2026/12/22 12:15 → 13:20");
  assert.equal(timeRangeLabel(start, iso(2026, 12, 23, 0, 0)), "2026/12/22 12:15 → 12/23 00:00");
  assert.equal(timeRangeLabel(start, iso(2027, 1, 1, 0, 0)), "2026/12/22 12:15 → 2027/1/1 00:00");
  assert.equal(timeRangeLabel(start), "2026/12/22 12:15 起");
});

test("历史详情渲染追问记录", async () => {
  const source = fs.readFileSync(new URL("../../web/pages/InterviewHistoryDetail.vue", import.meta.url), "utf8");
  const template = parse(source).descriptor.template!.content;
  const app = createSSRApp({
    render: compile(template),
    setup: () => ({
      archiveOpen: false, archiveDrafts: [], archiveFilter: "all", archiveLabels: { pending: "未归档" },
      shownAttempts: [{ id: 1, questionTitle: "什么是幂等？", rawAnswer: "回答", archiveStatus: "pending",
        standardAnswer: "参考答案", evaluation: { score: 80, comment: "方向对" },
        followups: [{ question: "幂等和可重复执行是一回事吗？", answer: "两者是包含关系。" }] }],
      canArchive: () => true, selected: [],
      loading: false, deleting: false, summary: "", refilingId: null,
      removeSession: () => {}, refile: () => {},
      durationLabel, resumeLabel, statLabel, timeLabel, timeRangeLabel, topicLabel,
      personLabel: () => "张三", sessionLabel: () => "技术面试", interviewCounts: () => "出题 1", elapsedLabel: () => "2 分钟", jobLabel: () => "",
      renderMarkdown: (text: string) => text,
      route: { params: { id: "1" } },
      detail: {
        session: { series: "Java", chapterPath: "Java/状态机.md", resumePath: "alice/resume.html", startedAt: "2026-01-01" },
        questionCount: 12, answeredCount: 8, viewedCount: 3, unansweredCount: 1, averageScore: 80,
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
  assert.match(html, /<dl class="hero-metrics"/);
  assert.match(html, /<dt>仅看参考答案<\/dt><dd>3<\/dd>/);
  assert.match(html, /<dt>未作答<\/dt><dd>1<\/dd>/);
  assert.match(html, /<dt>面试时间<\/dt>/);
  assert.ok(html.indexOf("技术面试") < html.indexOf('class="hero-metrics"'));
  assert.match(html, /面试官点评/);
  assert.match(html, /追问记录（1 条）/);
  assert.match(html, /幂等和可重复执行是一回事吗？/);
  assert.match(html, /两者是包含关系。/);
  assert.match(html, /<details/);
});
