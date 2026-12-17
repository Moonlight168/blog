import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";

/** 截取页面里的切题守卫段（act / confirmSkip / executeAction / currentQuestionUntouched）单独执行 */
const SOURCE = fs.readFileSync(new URL("../../web/pages/InterviewWorkspace.vue", import.meta.url), "utf8");
const GUARD = SOURCE.match(/\/\*\* 「下一题」[\s\S]*?function currentQuestionUntouched\(\): boolean \{[\s\S]*?\n\}/)?.[0];
assert.ok(GUARD, "InterviewWorkspace.vue 里找不到切题守卫代码段");

interface FakeMessage {
  kind: string;
  pending?: boolean;
}

function build(messages: FakeMessage[], mode = "interview") {
  const skipConfirmOpen = { value: false };
  const calls: unknown[] = [];
  const deps: Record<string, unknown> = {
    session: { value: { mode } },
    messages: { value: messages },
    skipConfirmOpen,
    pendingAction: { value: "" },
    draft: { value: "" },
    holdingVoice: { value: false },
    holdCancelArmed: { value: false },
    mediaRecorder: null,
    voiceActive: false,
    transcribing: { value: false },
    pendingVoiceAudio: { value: null },
    cancelCapture: () => {},
    submit: async (body: unknown) => { calls.push(body); return true; },
  };
  const names = Object.keys(deps);
  const code = ts.transpileModule(`${GUARD}\nreturn { act, confirmSkip };`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const fns = new Function(...names, code)(...names.map((name) => deps[name])) as { act: (action: string) => Promise<unknown>; confirmSkip: () => Promise<unknown> };
  return { act: fns.act, confirmSkip: fns.confirmSkip, skipConfirmOpen, calls };
}

test("当前题没作答也没看答案时，点「下一题」只弹确认，不直接出题", async () => {
  const page = build([{ kind: "question" }]);
  await page.act("next");
  assert.equal(page.skipConfirmOpen.value, true, "应弹跳过确认");
  assert.deepEqual(page.calls, [], "确认前不能发出出题请求");
});

test("已经作答（有点评）的题点「下一题」直接切题，不打扰", async () => {
  const page = build([{ kind: "question" }, { kind: "text" }, { kind: "evaluation" }, { kind: "answer" }]);
  await page.act("next");
  assert.equal(page.skipConfirmOpen.value, false);
  assert.deepEqual(page.calls, [{ action: "next" }]);
});

test("查看答案（reveal）之后点「下一题」也算已处理，直接切题", async () => {
  const page = build([{ kind: "question" }, { kind: "answer" }]);
  await page.act("next");
  assert.deepEqual(page.calls, [{ action: "next" }]);
});

test("点评还在流式生成（pending）时不算已处理，仍然先确认", async () => {
  const page = build([{ kind: "question" }, { kind: "evaluation", pending: true }]);
  await page.act("next");
  assert.equal(page.skipConfirmOpen.value, true);
  assert.deepEqual(page.calls, []);
});

test("确认跳过后才真正发出出题请求，并带 skip 标记", async () => {
  const page = build([{ kind: "question" }]);
  await page.act("next");
  assert.deepEqual(page.calls, []);
  await page.confirmSkip();
  assert.deepEqual(page.calls, [{ action: "next", skip: true }]);
  assert.equal(page.skipConfirmOpen.value, false);
});

test("编码面试不弹确认：代码题没有「作答完成」的标志，直接切题", async () => {
  const page = build([{ kind: "question" }], "coding");
  await page.act("next");
  assert.equal(page.skipConfirmOpen.value, false);
  assert.deepEqual(page.calls, [{ action: "next" }]);
});
