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
  const root = setupResume(JSON.stringify({ projects: [{ id: "demo", name: "示例项目", memory: "记住这一句" }] }));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    if (previousDir === undefined) delete process.env.INTERVIEW_PERSON_DIR;
    else process.env.INTERVIEW_PERSON_DIR = previousDir;
  });
  const base = await serveRoutes(t, routes);
  const response = await fetch(`${base}${API.projects}`);
  assert.equal(response.status, 200);
  const payload = await response.json() as { projects: Array<{ id: string; memory: string }>; updatedAt: string };
  assert.equal(payload.projects[0].id, "demo");
  assert.equal(payload.projects[0].memory, "记住这一句");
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
