import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { compile, createSSRApp, defineComponent, h } from "vue";
import { renderToString } from "vue/server-renderer";
import ts from "typescript";

test("暂停和继续时用服务端返回的消息同步聊天区", async () => {
  const source = fs.readFileSync(new URL("../../web/pages/InterviewWorkspace.vue", import.meta.url), "utf8");
  const toggleSource = source.match(/async function togglePause\(\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(toggleSource);
  const code = ts.transpileModule(toggleSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  for (const wasPaused of [false, true]) {
    const messages = { value: [{ id: 20, kind: "question" }] };
    const latest = [{ id: 21, kind: "question" }];
    const deps = {
      session: { value: { id: "session", status: wasPaused ? "paused" : "active" } },
      messages, sending: { value: false }, pausing: { value: false }, finished: { value: false },
      paused: { value: wasPaused },
      API: { interviewPause: () => "pause", interviewResume: () => "resume" },
      api: async () => ({ session: { id: "session", status: wasPaused ? "active" : "paused" }, messages: latest }),
      toast: { success() {}, error: assert.fail },
      clearAutoPaused() {},
    };
    const toggle = new Function(...Object.keys(deps), `${code}; return togglePause;`)(...Object.values(deps));
    await toggle();
    assert.deepEqual(messages.value, latest);
  }
});

test("取消发送恢复旧草稿，但不覆盖等待期间输入的新草稿", async () => {
  const source = fs.readFileSync(new URL("../../web/pages/InterviewWorkspace.vue", import.meta.url), "utf8");
  const sendSource = source.match(/async function send\(value = draft.value\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(sendSource);
  // 执行页面本身的发送函数，只替换 HTTP 提交边界。
  const code = ts.transpileModule(sendSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  for (const newDraft of ["", "等待期间的新草稿"]) {
    const draft = { value: "原消息" };
    const submit = async (_body: unknown, restore: () => void) => { draft.value = newDraft; restore(); };
    const pendingAction = { value: "" };
    const send = new Function("draft", "sending", "pausing", "submit", "pendingAction", "session", "active", "paused", "interviewCommand", `${code}; return send;`)(draft, { value: false }, { value: false }, submit, pendingAction, { value: null }, { value: true }, { value: false }, () => null);
    await send();
    assert.equal(draft.value, newDraft || "原消息");
  }
});

test("完整模拟有效作答后自动切题，答疑和结束后不切题", async () => {
  const source = fs.readFileSync(new URL("../../web/pages/InterviewWorkspace.vue", import.meta.url), "utf8");
  const sendSource = source.match(/async function send\(value = draft.value\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(sendSource);
  const code = ts.transpileModule(sendSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  for (const scenario of [
    { mode: "interview", full: true, next: true },
    { mode: "hr", full: true, next: true },
    { mode: "coding", full: true, next: true, newDraft: "等待期间输入" },
    { mode: "written", full: true, next: true },
    { mode: "written", full: true, finished: true, next: false },
    { mode: "interview", full: true, clarification: true, next: false },
    { mode: "interview", full: true, failed: true, next: false },
    { mode: "interview", full: false, next: false },
    { mode: "interview", full: false, autoNext: true, next: true },
    { mode: "interview", full: false, autoNext: true, newDraft: "继续补充", next: false },
    { mode: "written", full: false, autoNext: true, next: false },
  ]) {
    const actions: unknown[][] = [];
    const draft = { value: "我的回答" };
    const active = { value: true };
    const session = { value: { mode: scenario.mode, completedCount: 1, settings: {
      full: scenario.full, autoNext: Boolean(scenario.autoNext),
    } } };
    const deps = {
      draft, active, session, sending: { value: false }, pausing: { value: false },
      paused: { value: false }, pendingAction: { value: "" }, interviewCommand: () => null,
      act: (...args: unknown[]) => { actions.push(args); },
      submit: async () => {
        draft.value = scenario.newDraft ?? "";
        if (!scenario.clarification && !scenario.failed) session.value.completedCount++;
        active.value = !scenario.finished;
        return !scenario.failed;
      },
    };
    const send = new Function(...Object.keys(deps), `${code}; return send;`)(...Object.values(deps));
    await send();
    assert.deepEqual(actions, scenario.next ? [["next", scenario.full]] : [], JSON.stringify(scenario));
  }
});

test("发送期间主按钮显示停止，空草稿不影响停止入口", async () => {
  const source = fs.readFileSync(new URL("../../web/pages/InterviewWorkspace.vue", import.meta.url), "utf8");
  const toolbar = source.match(/<div class="composer-actions">[\s\S]*?<\/div>/)?.[0];
  assert.ok(toolbar);
  for (const running of [true, false]) {
    const app = createSSRApp({
      render: compile(toolbar),
      setup: () => ({
        activeRequest: running ? { turnId: "turn-a", controller: new AbortController() } : null,
        aiStage: "", session: {}, finished: false, sending: running,
        pausing: false, paused: false, active: true, draft: "",
        togglePause() {}, act() {}, send() {}, endConfirmOpen: false,
      }),
    });
    app.component("NButton", defineComponent({
      props: ["disabled"],
      setup: (props, { slots }) => () => h("button", { disabled: props.disabled }, slots.default?.()),
    }));
    const html = await renderToString(app);
    if (running) {
      assert.match(html, /<button[^>]*>停止<\/button>/);
      assert.doesNotMatch(html, /<button[^>]*disabled[^>]*>停止/);
      assert.doesNotMatch(html, />发送<\/button>/);
    } else {
      assert.match(html, />发送<\/button>/);
      assert.doesNotMatch(html, />停止<\/button>/);
    }
  }
});

test("暂停时可发送消息或切题，只有未作答未查看的题可以查看答案", async () => {
  const source = fs.readFileSync(new URL("../../web/pages/InterviewWorkspace.vue", import.meta.url), "utf8");
  const toolbar = source.match(/<div class="composer-actions">[\s\S]*?<\/div>/)?.[0];
  assert.ok(toolbar);
  const render = compile(toolbar);
  for (const currentQuestionState of ["unanswered", "answered", "viewed"]) {
    const app = createSSRApp({
      render,
      setup: () => ({
        activeRequest: null, aiStage: "", pendingAction: "", session: { id: "s1", settings: {}, currentQuestionState },
        finished: false, sending: false, pausing: false, paused: true, active: false, draft: "准备发送",
        togglePause() {}, act() {}, send() {}, endConfirmOpen: false,
      }),
    });
    app.component("NButton", defineComponent({
      props: ["disabled"],
      setup: (props, { slots }) => () => h("button", { disabled: props.disabled }, slots.default?.()),
    }));
    const html = await renderToString(app);
    assert.match(html, /<button(?![^>]*disabled)[^>]*>结束<\/button>/);
    assert.match(html, /<button(?![^>]*disabled)[^>]*>下一题<\/button>/);
    assert.match(html, /<button(?![^>]*disabled)[^>]*>发送<\/button>/);
    const reveal = html.match(/<button[^>]*>查看答案<\/button>/)?.[0];
    assert.ok(reveal);
    assert.equal(reveal.includes("disabled"), currentQuestionState !== "unanswered");
  }
});

test("停止请求结束时只断开点击停止时捕获的本地连接", async () => {
  const source = fs.readFileSync(new URL("../../web/pages/InterviewWorkspace.vue", import.meta.url), "utf8");
  const stopSource = source.match(/async function stopGenerating\(\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(stopSource);
  const code = ts.transpileModule(stopSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const first = { turnId: "turn-a", controller: new AbortController() };
  const second = { turnId: "turn-b", controller: new AbortController() };
  const activeRequest = { value: first };
  const deps = {
    session: { value: { id: "session" } }, activeRequest, stopRequested: { value: false },
    API: { interviewCancel: () => "cancel" },
    api: async (_path: string, options: { body: string }) => {
      assert.deepEqual(JSON.parse(options.body), { turnId: first.turnId });
      activeRequest.value = second;
    },
  };
  const stop = new Function(...Object.keys(deps), `${code}; return stopGenerating;`)(...Object.values(deps));
  await stop();
  assert.equal(first.controller.signal.aborted, true);
  assert.equal(second.controller.signal.aborted, false);
});
