import assert from "node:assert/strict";
import test from "node:test";

import { resumeForPhase, resumeForPrompt, resumeSections } from "../../../server/modules/interview/plan.ts";

const RESUME = [
  "# 张三",
  "",
  "## 个人优势",
  "表达清楚，学习快",
  "",
  "## 专业技能",
  "Java、Redis、MySQL",
  "",
  "## 实习经历",
  "星辰科技：订单系统开发",
  "",
  "## 项目经历",
  "FlowMind：流程设计平台",
  "",
  "## 教育经历",
  "某某大学",
].join("\n");

test("按二级标题取简历板块", () => {
  const skills = resumeSections(RESUME, ["专业技能"]);
  assert.match(skills, /Java、Redis、MySQL/);
  assert.doesNotMatch(skills, /实习经历|星辰科技|个人优势/);
  const projects = resumeSections(RESUME, ["实习经历", "项目经历"]);
  assert.match(projects, /星辰科技/);
  assert.match(projects, /FlowMind/);
  assert.doesNotMatch(projects, /个人优势|教育经历/);
  assert.equal(resumeSections(RESUME, ["不存在的板块"]), "");
});

test("八股切专业技能，项目切实习+项目经历，看法返回空串表示发完整简历", () => {
  assert.match(resumeForPhase(RESUME, "basics"), /Java、Redis、MySQL/);
  assert.doesNotMatch(resumeForPhase(RESUME, "basics"), /FlowMind/);
  const project = resumeForPhase(RESUME, "project");
  assert.match(project, /星辰科技/);
  assert.match(project, /FlowMind/);
  assert.equal(resumeForPhase(RESUME, "view"), "");
  assert.equal(resumeForPhase(RESUME, undefined), "");
});

test("优化答案用 resumeForPrompt：能切按题型切，切不到或看法/未知发完整简历", () => {
  assert.match(resumeForPrompt(RESUME, "basics"), /Java、Redis、MySQL/);
  assert.doesNotMatch(resumeForPrompt(RESUME, "basics"), /FlowMind/);
  assert.match(resumeForPrompt(RESUME, "project"), /FlowMind/);
  assert.equal(resumeForPrompt(RESUME, "view"), RESUME);
  assert.equal(resumeForPrompt(RESUME, "hr"), RESUME);
  assert.equal(resumeForPrompt(RESUME, undefined), RESUME);
  const noSections = "只有一段没有二级标题的简历文本";
  assert.equal(resumeForPrompt(noSections, "basics"), noSections, "板块匹配不到时退回完整简历");
  assert.equal(resumeForPrompt("", "project"), "");
});
