import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { factsCatalogText, findProjectFact, matchProjectFact, readProjectFacts } from "../../../server/modules/interview/project-facts.ts";

function createFactsFixture(): { resumePath: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "project-facts-"));
  const resumePath = path.join(root, "临时简历.md");
  fs.writeFileSync(resumePath, "# 简历");
  const dir = path.join(root, "面试准备", "项目事实");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "README.md"), "# 索引\n\n## 事实速查（答案生成用）\n不应被读取\n");
  fs.writeFileSync(path.join(dir, "项目A.md"), [
    "# 项目A", "",
    "## 事实速查（答案生成用）", "",
    "匹配词：项目A、proj-a", "",
    "- 定位：用到了状态图重试", "",
    "## 1. 基本档案", "",
    "长文档正文不应进入速查", "",
  ].join("\n"));
  fs.writeFileSync(path.join(dir, "项目B.md"), [
    "# 项目B", "",
    "## 事实速查（答案生成用）", "",
    "匹配词：通用词", "",
    "- 项目B 的事实", "",
  ].join("\n"));
  return { resumePath, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test("事实速查只取速查段，不把整份底稿塞进去", () => {
  const { resumePath, cleanup } = createFactsFixture();
  try {
    const facts = readProjectFacts(resumePath);
    assert.deepEqual(facts.map((fact) => fact.name).sort(), ["项目A", "项目B"], "README 不是项目，不应读取");
    const projectA = facts.find((fact) => fact.name === "项目A");
    assert.ok(projectA, "应读到项目A");
    assert.deepEqual(projectA.aliases, ["项目A", "proj-a"]);
    assert.match(projectA.content, /状态图重试/);
    assert.doesNotMatch(projectA.content, /匹配词|长文档正文/, "别名行与后续章节都应剥掉");
    assert.match(projectA.brief, /定位：用到了状态图重试/);
    assert.ok(projectA.brief.length <= 61, "简介要截短，只够模型判断要不要查阅");
    assert.match(factsCatalogText(facts), /- 项目B：项目B 的事实/);
  } finally {
    cleanup();
  }
});

test("按模型给出的项目名/别名找回底稿", () => {
  const { resumePath, cleanup } = createFactsFixture();
  try {
    const facts = readProjectFacts(resumePath);
    assert.equal(findProjectFact(facts, "项目A")?.name, "项目A");
    assert.equal(findProjectFact(facts, "proj-a")?.name, "项目A");
    assert.equal(findProjectFact(facts, "PROJ-A")?.name, "项目A", "匹配忽略大小写");
    assert.equal(findProjectFact(facts, "项目A 智能平台")?.name, "项目A", "完整标题也命中");
    assert.equal(findProjectFact(facts, "不存在的项目"), null);
  } finally {
    cleanup();
  }
});

test("按题目文本强制匹配项目：别名命中，命中词越长越优先", () => {
  const { resumePath, cleanup } = createFactsFixture();
  try {
    const facts = readProjectFacts(resumePath);
    assert.equal(matchProjectFact(facts, "讲讲你在 proj-a 里怎么做的？")?.name, "项目A");
    assert.equal(matchProjectFact(facts, "通用词和项目A 同时出现")?.name, "项目A", "完整项目名比泛词更长，优先命中");
    assert.equal(matchProjectFact(facts, "HashMap 扩容原理？"), null);
    assert.equal(matchProjectFact(facts, ""), null);
  } finally {
    cleanup();
  }
});

test("目录不存在或未传简历路径时返回空数组，不报错", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "project-facts-empty-"));
  try {
    assert.deepEqual(readProjectFacts(path.join(root, "临时简历.md")), []);
    assert.deepEqual(readProjectFacts(undefined), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
