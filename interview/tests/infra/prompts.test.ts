import assert from "node:assert/strict";
import test from "node:test";
import { readPrompt, renderPrompt, promptPath } from "../../server/infra/prompts.ts";

test("提示词读取规则和任务分支，资料占位符不会被重复展开", () => {
  assert.match(readPrompt("interview/rules"), /评分标准/);
  const result = renderPrompt("interview/resume-context#yes", { v1: "资料中的 {{v2}}" });
  assert.match(result, /资料中的 \{\{v2\}\}/);
  assert.throws(() => renderPrompt("interview/resume-context#yes"), /缺少参数/);
  assert.throws(() => readPrompt("interview/resume-context#missing"), /模板不存在/);
  assert.throws(() => promptPath("../private"), /无效/);
});
