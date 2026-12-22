import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { serveRoutes } from "../helpers/api-fixture.ts";
import { API } from "../../shared/routes.ts";
import { config } from "../../server/infra/config/index.ts";

const { default: routes } = await import("../../server/api/projects.ts");

function setupResume(content: string | null): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "projects-"));
  const file = path.join(root, "alice", "面试准备", "我的项目.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (content !== null) fs.writeFileSync(file, content);
  config.resumeDir = root;
  process.env.INTERVIEW_PERSON_DIR = "alice";
  return root;
}

test("我的项目接口从私有目录读取内容并返回更新时间", async (t) => {
  const previousDir = process.env.INTERVIEW_PERSON_DIR;
  const sections = [{ title: "业务功能", features: [{ title: "申请", detail: "保存草稿" }] }];
  const root = setupResume(JSON.stringify({ projects: [{ id: "demo", name: "示例项目", sections, memory: "记住这一句" }] }));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    if (previousDir === undefined) delete process.env.INTERVIEW_PERSON_DIR;
    else process.env.INTERVIEW_PERSON_DIR = previousDir;
  });
  const base = await serveRoutes(t, routes);
  const response = await fetch(`${base}${API.projects}`);
  assert.equal(response.status, 200);
  const payload = await response.json() as { projects: Array<{ id: string; sections: unknown }>; updatedAt: string };
  assert.equal(payload.projects[0].id, "demo");
  assert.deepEqual(payload.projects[0].sections, sections);
  assert.ok(!("memory" in payload.projects[0]));
  assert.ok(!Number.isNaN(Date.parse(payload.updatedAt)));
});

test("我的项目文件缺失返回 404，格式损坏返回 500", async (t) => {
  const previousDir = process.env.INTERVIEW_PERSON_DIR;
  t.after(() => {
    if (previousDir === undefined) delete process.env.INTERVIEW_PERSON_DIR;
    else process.env.INTERVIEW_PERSON_DIR = previousDir;
  });
  const brokenRoot = setupResume("{ 不是 JSON");
  t.after(() => fs.rmSync(brokenRoot, { recursive: true, force: true }));
  const base = await serveRoutes(t, routes);
  assert.equal((await fetch(`${base}${API.projects}`)).status, 500);

  const missingRoot = setupResume(null);
  t.after(() => fs.rmSync(missingRoot, { recursive: true, force: true }));
  const missing = await fetch(`${base}${API.projects}`);
  assert.equal(missing.status, 404);
  assert.match((await missing.json() as { error: string }).error, /还没有项目内容/);
});

test("我的项目只读取本人的简历项目，按职责标签关联同一项目的详解", async (t) => {
  const previousDir = process.env.INTERVIEW_PERSON_DIR;
  const root = setupResume(JSON.stringify({ projects: [
    { id: "demo", name: "示例流程平台", shortName: "示例流程", summary: "项目概览", sections: [
      { title: "设计", features: [{ id: "demo-approval", resumeTopic: "审批设计", title: "审批节点配置", detail: "配置相应用户任务" }] },
    ] },
    { id: "unlisted", name: "其他项目", shortName: "其他项目", sections: [
      { title: "其它设计", features: [{ id: "other-form", resumeTopic: "表单设计", title: "其它项目的表单", detail: "使用独立配置" }] },
    ] },
  ] }));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    if (previousDir === undefined) delete process.env.INTERVIEW_PERSON_DIR;
    else process.env.INTERVIEW_PERSON_DIR = previousDir;
  });
  fs.writeFileSync(path.join(root, "alice", "张三-27届.html"), `
    <section><div class="section-title">项目经历</div>
      <div class="proj-item">
        <span class="item-title">示例流程（审批平台）</span>
        <span class="role">独立开发</span>
        <div class="proj-desc">支持填写并提交申请</div>
        <ol><li>审批设计：配置<b>处理节点</b></li><li>表单设计：校验必填字段</li></ol>
      </div>
      <div class="proj-item">
        <span class="item-title">未收录项目</span>
        <ol><li>未收录的项目职责</li></ol>
      </div>
    </section>
    <section><div class="section-title">教育经历</div><p>某大学</p></section>`);
  const base = await serveRoutes(t, routes);
  const response = await fetch(`${base}${API.projects}`);
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.deepEqual(payload.projects[0].resume, {
    description: "支持填写并提交申请",
    responsibilities: ["审批设计：配置处理节点", "表单设计：校验必填字段"],
    detailLinks: { "审批设计：配置处理节点": "demo-approval" },
  });
  assert.equal(payload.projects[1].resume, undefined);
  assert.doesNotMatch(JSON.stringify(payload), /未收录|某大学|张三/);
});
