import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { compile, createSSRApp } from "vue";
import { renderToString } from "vue/server-renderer";

test("我的项目页展示业务功能、表单和项目资料", async () => {
  const source = fs.readFileSync(new URL("../../web/pages/MyProjects.vue", import.meta.url), "utf8");
  const template = source.match(/<template>([\s\S]*)<\/template>/)?.[1];
  assert.ok(template, "应当能截出页面模板");

  const project = {
    id: "demo",
    name: "演示项目名称",
    shortName: "演示项目",
    summary: "审批流程的设计与办理",
    sections: [{ title: "业务功能", features: [{
      id: "demo-form", title: "申请表单", background: "申请需经过业务主管审批", requirement: "申请人可保存未填写完的表单",
      detail: "填写申请后可提交审批",
    }] }],
    sources: ["项目用户手册"],
    resume: { description: "审批业务系统", responsibilities: ["维护表单字段和审批节点", "未关联的职责"],
      detailLinks: { "维护表单字段和审批节点": "demo-form" } },
    followups: [{ question: "常见追问问题", answer: "常见追问回答" }],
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
  assert.match(html, /业务功能/);
  assert.match(html, /申请表单/);
  assert.match(html, /填写申请后可提交审批/);
  assert.match(html, /项目用户手册/);
  assert.match(html, /简历中的项目描述/);
  assert.match(html, /维护表单字段和审批节点/);
  assert.match(html, /href="#demo-form"[^>]*>维护表单字段和审批节点/);
  assert.match(html, /id="demo-form"/);
  assert.match(html, /背景[\s\S]*申请需经过业务主管审批/);
  assert.match(html, /需求[\s\S]*申请人可保存未填写完的表单/);
  assert.match(html.replace(/<!--[\s\S]*?-->/g, ""), /<li>未关联的职责<\/li>/);
  assert.ok(html.indexOf("简历中的项目描述") < html.indexOf("项目概览"));
  assert.ok(html.indexOf("项目概览") < html.indexOf("业务功能"));
  assert.doesNotMatch(html, /常见追问问题/);
});
