import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";

/** 截取页面里的切题守卫段单独执行 */
const SOURCE = fs.readFileSync(new URL("../../web/pages/InterviewWorkspace.vue", import.meta.url), "utf8");
const GUARD = SOURCE.match(/\/\*\* 「下一题」[\s\S]*?async function executeAction\([\s\S]*?\n\}/)?.[0];
assert.ok(GUARD, "InterviewWorkspace.vue 里找不到切题守卫代码段");

function build(state: string, { mode = "interview", full = false, nextSucceeds = true, status = "active" } = {}) {
  const skipConfirmOpen = { value: false };
  const draft = { value: "未发送的草稿" };
  const calls: unknown[] = [];
  const resumeActionAt = { value: null as number | null };
  const resumeTimes: Array<number | null> = [];
  const deps: Record<string, unknown> = {
    session: { value: { mode, status, settings: { full }, currentQuestionState: state } },
    messages: { value: [{ kind: "question", id: 7 }] },
    skipQuestionMessageId: undefined,
    skipConfirmOpen,
    pendingAction: { value: "" },
    resumeActionAt,
    draft,
    holdingVoice: { value: false },
    holdCancelArmed: { value: false },
    mediaRecorder: null,
    voiceActive: false,
    transcribing: { value: false },
    pendingVoiceAudio: { value: null },
    cancelCapture: () => {},
    submit: async (body: unknown) => { calls.push(body); resumeTimes.push(resumeActionAt.value); return nextSucceeds; },
  };
  const names = Object.keys(deps);
  const code = ts.transpileModule(`${GUARD}\nreturn { act, confirmSkip };`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const fns = new Function(...names, code)(...names.map((name) => deps[name])) as { act: (action: string) => Promise<unknown>; confirmSkip: () => Promise<unknown> };
  return { act: fns.act, confirmSkip: fns.confirmSkip, skipConfirmOpen, calls, draft, resumeActionAt, resumeTimes };
}

test("当前题没作答也没看答案时，点「下一题」只弹确认，不直接出题", async () => {
  const page = build("unanswered");
  await page.act("next");
  assert.equal(page.skipConfirmOpen.value, true, "应弹跳过确认");
  assert.deepEqual(page.calls, [], "确认前不能发出出题请求");
});

test("已作答的题直接切题，完整模拟隐藏点评也能切题", async () => {
  for (const full of [false, true]) {
    const page = build("answered", { full });
    await page.act("next");
    assert.equal(page.skipConfirmOpen.value, false);
    assert.deepEqual(page.calls, [{ action: "next", questionMessageId: 7 }]);
  }
});

test("查看答案（reveal）之后点「下一题」也算已处理，直接切题", async () => {
  const page = build("viewed");
  await page.act("next");
  assert.deepEqual(page.calls, [{ action: "next", questionMessageId: 7 }]);
});

test("确认跳过后才真正发出出题请求，并带 skip 标记", async () => {
  const page = build("unanswered");
  await page.act("next");
  assert.deepEqual(page.calls, []);
  await page.confirmSkip();
  assert.deepEqual(page.calls, [{ action: "next", skip: true, questionMessageId: 7 }]);
  assert.equal(page.skipConfirmOpen.value, false);
});

test("编码面试也能确认跳过，切题失败时保留草稿", async () => {
  const page = build("unanswered", { mode: "coding", nextSucceeds: false });
  await page.act("next");
  assert.equal(page.skipConfirmOpen.value, true);
  await page.confirmSkip();
  assert.deepEqual(page.calls, [{ action: "next", skip: true, questionMessageId: 7 }]);
  assert.equal(page.draft.value, "未发送的草稿");
});

test("暂停时确认跳过或查看答案才启动计时，失败后清除临时计时", async () => {
  const next = build("unanswered", { status: "paused", nextSucceeds: false });
  await next.act("next");
  assert.equal(next.skipConfirmOpen.value, true);
  assert.equal(next.resumeActionAt.value, null);
  await next.confirmSkip();
  assert.equal(typeof next.resumeTimes[0], "number");
  assert.equal(next.resumeActionAt.value, null);

  const reveal = build("unanswered", { status: "paused" });
  await reveal.act("reveal");
  assert.deepEqual(reveal.calls, [{ action: "reveal" }]);
  assert.equal(typeof reveal.resumeTimes[0], "number");
});
