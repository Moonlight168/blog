import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { compile, createSSRApp } from "vue";
import { renderToString } from "vue/server-renderer";

test("我的项目页按项目渲染记忆点、亮点、追问和边界", async () => {
  const source = fs.readFileSync(new URL("../../web/pages/MyProjects.vue", import.meta.url), "utf8");
  const template = source.match(/<template>([\s\S]*)<\/template>/)?.[1];
  assert.ok(template, "应当能截出页面模板");

  const project = {
    id: "demo",
    name: "演示项目名称",
    shortName: "演示项目",
    badge: "毕业设计 · 独立开发",
    period: "2026.03 – 至今",
    role: "独立开发",
    summary: "一句话定位这个项目",
    memory: "先记住这一句核心记忆点",
    keywords: ["关键词甲", "关键词乙"],
    stack: ["Java", "Redis"],
    highlights: [{ title: "亮点标题", detail: "亮点说明文字" }],
    followups: [{ question: "常见追问问题", answer: "常见追问回答" }],
    boundary: "讲的时候守住边界",
  };
  const app = createSSRApp({
    render: compile(template),
    setup: () => ({
      projects: [project],
      activeProject: project,
      activeId: "demo",
      loading: false,
      error: "",
      updatedAt: "2026/12/22",
      load() {},
      selectProject() {},
    }),
  });
  const html = await renderToString(app);

  assert.match(html, /我的项目/);
  assert.match(html, /演示项目名称/);
  assert.match(html, /先记住这一句核心记忆点/);
  assert.match(html, /Java/);
  assert.match(html, /亮点标题/);
  assert.match(html, /常见追问问题/);
  assert.match(html, /讲的时候守住边界/);
});
