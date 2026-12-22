import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";

import { installBrowserEnv } from "../helpers/browser-env.ts";

// submit 会挂 visibilitychange 监听判断是不是切后台断的连，Node 里没有 document
installBrowserEnv();

const PAGE = new URL("../../web/pages/InterviewWorkspace.vue", import.meta.url);

/** 从页面源码里取出 submit，注入依赖后直接执行，避免为它单独拆文件 */
function loadSubmit(): (deps: Record<string, unknown>) => (body: Record<string, unknown>, restore?: () => void) => Promise<boolean> {
  const source = fs.readFileSync(PAGE, "utf8");
  const submitSource = source.match(/async function submit\(body: Record<string, unknown>, restoreDraft\?: \(\) => void\) \{[\s\S]*?\r?\n\}\r?\n/)?.[0];
  const matchSource = source.match(/function hasNewMessages\([\s\S]*?\r?\n\}/)?.[0];
  assert.ok(submitSource, "找不到 submit 函数");
  assert.ok(matchSource, "找不到消息恢复判断");
  const code = ts.transpileModule(`${matchSource}\n${submitSource}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return (deps) => new Function(...Object.keys(deps), `${code}; return submit;`)(...Object.values(deps));
}

function baseDeps(messages: { value: unknown[] }, apiStream: unknown) {
  return {
    session: { value: { id: "s1", status: "active" } },
    messages,
    sending: { value: false },
    resumeActionAt: { value: null as number | null },
    stopRequested: { value: false },
    aiStage: { value: "" },
    activeRequest: { value: null },
    apiStream,
    scrollBottom: async () => {},
    syncMessages: async () => false,
    toast: { error() {} },
    API: { interviewMessages: (id: string) => `/api/interviews/${id}/messages` },
    EVENT: { stage: "stage", tool: "tool", draft: "draft", evaluation: "evaluation" },
    localStorage: { removeItem() {} },
  };
}

test("发送回答时自己的消息立刻上屏，模型返回前就能看到", async () => {
  const makeSubmit = loadSubmit();
  const messages = { value: [] as Record<string, unknown>[] };
  let seenAfterDraft: Record<string, unknown>[] = [];
  const apiStream = async (_url: string, _options: unknown, onEvent: (event: Record<string, unknown>) => void) => {
    // 模型刚开始流式输出：上一条 AI 气泡该被替换，但自己的消息不能丢
    onEvent({ type: "draft", content: "第一个追问片段" });
    seenAfterDraft = [...messages.value];
    return { session: { id: "s1", status: "active" }, messages: [] };
  };
  const submit = makeSubmit(baseDeps(messages, apiStream)) as (body: Record<string, unknown>) => Promise<boolean>;

  assert.equal(await submit({ content: "我的回答" }), true);
  assert.ok(
    seenAfterDraft.some((message) => message.role === "user" && message.content === "我的回答"),
    "流式输出期间自己的消息必须还在对话里",
  );
  assert.ok(seenAfterDraft.some((message) => message.role === "assistant" && message.pending === true));
});

test("请求失败时自己的消息留在对话里，草稿还给用户重发", async () => {
  const makeSubmit = loadSubmit();
  const messages = { value: [] as Record<string, unknown>[] };
  const apiStream = async () => { throw new Error("模型超时"); };
  const submit = makeSubmit(baseDeps(messages, apiStream)) as (body: Record<string, unknown>, restore?: () => void) => Promise<boolean>;
  let restored = false;

  assert.equal(await submit({ content: "我的回答" }, () => { restored = true; }), false);
  // 服务端很可能已经存下这条回答，删掉就会「聊天里没有、AI 上下文里却有」
  assert.equal(messages.value.length, 1, "只收掉 AI 的临时气泡");
  assert.equal(messages.value[0]?.pending, false, "失败后不留转圈状态");
  assert.equal(restored, true);
});

test("暂停中发送时立即开始计时，失败后恢复暂停和草稿", async () => {
  const deps = baseDeps({ value: [] }, async () => {
    assert.equal(typeof deps.resumeActionAt.value, "number");
    throw new Error("模型超时");
  });
  deps.session.value.status = "paused";
  const submit = loadSubmit()(deps);
  let restored = false;
  assert.equal(await submit({ content: "我的回答" }, () => { restored = true; }), false);
  assert.equal(deps.session.value.status, "paused");
  assert.equal(deps.resumeActionAt.value, null);
  assert.equal(restored, true);
});

test("旧回答与失败消息完全相同时也恢复草稿，只有本轮新消息算保存", async () => {
  const oldMessage = { role: "user", id: 1, content: "我的回答" };
  for (const committed of [false, true]) {
    const messages = { value: [oldMessage] };
    const deps = baseDeps(messages, async () => { throw new Error("连接中断"); });
    deps.syncMessages = async () => {
      messages.value = committed ? [oldMessage, { ...oldMessage, id: 2 }] : [oldMessage];
      return true;
    };
    const submit = loadSubmit()(deps);
    let restored = false;
    await submit({ content: oldMessage.content }, () => { restored = true; });
    assert.equal(restored, !committed);
  }
});

test("发送答案或查看答案时携带页面当前题 ID，跳过确认使用弹窗打开时的题 ID", async () => {
  const bodies: Record<string, unknown>[] = [];
  const deps = baseDeps({ value: [
    { kind: "question", id: 20 },
    { kind: "question", id: 21 },
    { kind: "followup", id: 22 },
  ] }, async (_url: string, options: { body: string }) => {
    bodies.push(JSON.parse(options.body));
    return { session: { id: "s1", status: "active" }, messages: deps.messages.value };
  });
  const submit = loadSubmit()(deps);
  await submit({ content: "我的回答" });
  await submit({ action: "reveal" });
  await submit({ action: "next", skip: true, questionMessageId: 20 });
  assert.deepEqual(bodies.map((body) => body.questionMessageId), [21, 21, 20]);
  assert.match(String(bodies[0].turnId), /^\d+(?:-\d+){3}$/);
});

test("新题里的相同文字不能让旧题被拒的作答误判为已保存", async () => {
  const question = { kind: "question", id: 20 };
  const messages = { value: [question] as Record<string, unknown>[] };
  const deps = baseDeps(messages, async () => { throw new Error("题目已更新"); });
  deps.syncMessages = async () => {
    messages.value = [question, { kind: "question", id: 21 }, { id: 22, role: "user", content: "不会" }];
    return true;
  };
  let restored = false;
  assert.equal(await loadSubmit()(deps)({ content: "不会" }, () => { restored = true; }), false);
  assert.equal(restored, true);
});
