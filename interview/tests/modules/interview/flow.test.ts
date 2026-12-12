import assert from "node:assert/strict";
import test from "node:test";

import { advanceInterview, handleInterviewFollowup, handleInterviewMessage } from "../../../server/modules/interview/flow.ts";
import { makeSession } from "../../helpers/factories.ts";
import type { Evaluation, SessionWithFocus } from "../../../shared/types.ts";

const QUESTION = { title: "当前题？", standardAnswer: "**锚点**：`短句`\n\n1. **要点**：短句" };

test("问满题量上限自动收尾：30 分钟折算 6 题", async () => {
  const target = session({ mode: "interview" });
  const result = await advanceInterview({
    session: target, ending: false, listAttempts: () => [], questionCount: 6,
    agent: {
      async summarize() { return "本场总评"; },
      async generateQuestion() { throw new Error("到了上限不该再出题"); },
    },
  });
  assert.equal(result.session.status, "completed");
  assert.deepEqual(result.messages.map((message) => message.kind), ["notice", "summary"]);
  assert.match(String(result.messages[0].content), /已问满 6 题/);
});

test("没到题量上限照常出下一题", async () => {
  const result = await advanceInterview({
    session: session({ mode: "interview" }), ending: false, listAttempts: () => [], questionCount: 5,
    agent: {
      async summarize() { throw new Error("不该收尾"); },
      async generateQuestion() { return { ...QUESTION }; },
    },
  });
  assert.equal(result.session.status, "active");
  assert.deepEqual(result.messages.map((message) => message.kind), ["question"]);
});

test("不限时场次按 60 分钟折算，问满 12 题同样收尾", async () => {
  const result = await advanceInterview({
    session: session({ mode: "interview", durationMinutes: 0 }), ending: false, listAttempts: () => [], questionCount: 12,
    agent: {
      async summarize() { return "本场总评"; },
      async generateQuestion() { throw new Error("到了上限不该再出题"); },
    },
  });
  assert.equal(result.session.status, "completed");
  assert.match(String(result.messages[0].content), /已问满 12 题/);
});

test("末题归档后自动收尾，总评读取含末题的记录并保留回滚句柄", async () => {
  const attempts: Array<{ title: string; score: number; comment: string }> = [];
  const rollback = async () => {};
  const target = session({ mode: "written", paperQuestions: [QUESTION], paperIndex: 0 });
  const result = await handleInterviewMessage({
    session: target, text: "回答",
    piAgent: { run: async () => ({ action: "answer", evaluation: { score: 83, comment: "末题点评" } }) },
    archive: async () => { attempts.push({ title: QUESTION.title, score: 83, comment: "末题点评" }); return { rollback }; },
    listAttempts: () => attempts,
    agent: { summarize: async ({ attempts: received }: { attempts: typeof attempts }) => {
      assert.deepEqual(received, [{ title: QUESTION.title, score: 83, comment: "末题点评" }]);
      return "含末题总评";
    } },
  });
  assert.equal(result.session.status, "completed");
  assert.deepEqual(result.messages.map((message) => message.kind), ["evaluation", "answer", "summary"]);
  assert.equal(result.rollbackArchive, rollback);
});

test("末题生成总评期间取消也回滚归档，不返回可提交结果", async () => {
  const controller = new AbortController();
  let rolledBack = false;
  await assert.rejects(handleInterviewMessage({
    session: session({ mode: "written", paperQuestions: [QUESTION], paperIndex: 0 }), text: "回答", signal: controller.signal,
    piAgent: { run: async () => ({ action: "answer", evaluation: { score: 83, comment: "点评" } }) },
    archive: async () => ({ rollback: async () => { rolledBack = true; } }),
    listAttempts: () => [],
    agent: { summarize: async () => { controller.abort(); return "总评"; } },
  }), /abort/i);
  assert.equal(rolledBack, true);
});
const session = (over: Partial<SessionWithFocus> = {}): SessionWithFocus =>
  makeSession({ id: "s1", status: "active", startedAt: new Date().toISOString(), currentQuestion: { ...QUESTION }, ...over });

interface EngineOptions {
  classifyAction?: "answer" | "followup";
  evaluateResult?: { score: number; comment: string };
  archiveResult?: Record<string, unknown>;
  archiveError?: Error | null;
  summarizeResult?: string;
  attempts?: Array<{ title: string; score: number }>;
}

/** 桩：覆盖项只改返回值，调用记录一律保留，避免自定义实现绕过断言。 */
function makeEngine({
  classifyAction = "answer",
  evaluateResult = { score: 80, comment: "结构清楚" },
  archiveResult = {},
  archiveError = null,
  summarizeResult = "本场总评",
  attempts = [],
}: EngineOptions = {}) {
  const calls: string[] = [];
  const agent = {
      async answerFollowup() { calls.push("answerFollowup"); return "答疑内容"; },
      async generateQuestion() {
        calls.push("generateQuestion");
        return { title: "下一题？", prompt: "下一题？", standardAnswer: "1. **要点**：x" };
      },
      async summarize() { calls.push("summarize"); return summarizeResult; },
  };
  const piAgent = { async run() {
    calls.push("piAgent");
    return classifyAction === "followup" ? { action: "followup", reply: "答疑内容" } : { action: "answer", evaluation: evaluateResult };
  } };
  const archive = async () => { calls.push("archive"); if (archiveError) throw archiveError; return archiveResult; };
  const listAttempts = (id: string) => { calls.push("listAttempts:" + id); return attempts; };
  const engine = {
    handle: (target: SessionWithFocus, text: string) =>
      handleInterviewMessage({ session: target, text, piAgent, agent, archive, listAttempts }),
    advance: (target: SessionWithFocus, ending: boolean) =>
      advanceInterview({ session: target, ending, agent, listAttempts }),
    listAttempts,
  };
  return { engine, calls };
}

test("一条消息就是一次回答：立刻点评，并给出标准答案", async () => {
  const { engine, calls } = makeEngine();
  const result = await engine.handle(session(), "我答的是这样的");

  assert.deepEqual(calls, ["piAgent", "archive"], "回答要由 Pi Agent 一次判断并点评，然后归档");
  assert.deepEqual(result.messages.map((m) => m.kind), ["evaluation", "answer"]);
  assert.equal(result.messages[1].content, QUESTION.standardAnswer, "要把宝典规范格式的标准答案讲出来");
  assert.equal(result.session.completedCount, 1);
});

test("说「不知道」和普通回答走同一条路，只是分数低", async () => {
  const { engine, calls } = makeEngine({ evaluateResult: { score: 0, comment: "这题没答上来，正常" } });
  const result = await engine.handle(session(), "这个不太清楚");

  assert.deepEqual(calls, ["piAgent", "archive"], "「不知道」也是一次回答，照样点评归档");
  assert.deepEqual(result.messages.map((m) => m.kind), ["evaluation", "answer"]);
  // Message.evaluation 在共享类型里是 unknown（DB 里存的是 JSON 串），这里按实际形状取
  const evaluation = result.messages[0].evaluation as Evaluation | undefined;
  assert.equal(evaluation?.score, 0);
});

test("没有标准答案时降级为提示文案", async () => {
  const { engine } = makeEngine();
  const result = await engine.handle({ ...session(), currentQuestion: { title: "题？" } }, "不会");
  assert.match(result.messages.find((m) => m.kind === "answer")?.content ?? "", /暂无标准答案/);
});

test("追问只答疑，不点评不归档", async () => {
  const { engine, calls } = makeEngine({ classifyAction: "followup" });
  const result = await engine.handle(session(), "那 G1 和 CMS 有什么区别？");

  assert.deepEqual(calls, ["piAgent"]);
  assert.deepEqual(result.messages.map((m) => m.kind), ["followup"]);
  assert.equal(result.session.completedCount, undefined);
});

test("追问记录前把零散原话整理成完整问句", async () => {
  const result = await handleInterviewMessage({
    session: session(),
    text: "那 G1 和 CMS 有啥区别",
    piAgent: { async run() { return { action: "followup", reply: "回收流程不同" }; } },
    agent: { async normalizeFollowup() { return "G1 和 CMS 的回收流程有什么区别？"; } },
  });

  assert.equal(result.userText, "G1 和 CMS 的回收流程有什么区别？");
  assert.deepEqual(result.messages.map((m) => m.kind), ["followup"]);
});

test("整理追问失败时保留原话", async () => {
  const result = await handleInterviewMessage({
    session: session(),
    text: "原话",
    piAgent: { async run() { return { action: "followup", reply: "答" }; } },
    agent: { async normalizeFollowup() { throw new Error("模型失败"); } },
  });

  assert.equal(result.userText, "原话");
});

test("结束后的追问也整理后记录", async () => {
  const result = await handleInterviewFollowup({
    session: session({ status: "completed" }),
    text: "刚才那题再讲讲",
    piAgent: { async run() { return { action: "followup", reply: "答" }; } },
    agent: { async normalizeFollowup() { return "刚才那道题的解题思路能再讲一遍吗？"; } },
  });

  assert.equal(result.userText, "刚才那道题的解题思路能再讲一遍吗？");
});

test("面试结束后仍可追问：只答疑，不评分也不归档", async () => {
  const calls: string[] = [];
  const piAgent = { async run(input: { followupOnly?: boolean }) {
    calls.push(`followupOnly:${input.followupOnly}`);
    return { action: "followup", reply: "这题的关键是先说结论再展开" };
  } };
  const result = await handleInterviewFollowup({
    session: session({ status: "completed" }), text: "刚才那题能再讲讲吗？", piAgent,
  });

  assert.deepEqual(calls, ["followupOnly:true"], "答疑必须明确告诉模型只回答问题");
  assert.deepEqual(result.messages.map((m) => m.kind), ["followup"]);
  assert.equal(result.messages[0].content, "这题的关键是先说结论再展开");
  assert.equal(result.commitArchive, undefined, "追问不产生归档");
});

test("结束后的追问被模型当成回答时也不评分，只回提示", async () => {
  let archived = false;
  const piAgent = { async run() { return { action: "answer", evaluation: { score: 100, comment: "满分" } }; } };
  const result = await handleInterviewFollowup({
    session: session({ status: "completed" }), text: "我的回答", piAgent,
    archive: async () => { archived = true; return {}; },
  });

  assert.deepEqual(result.messages.map((m) => m.kind), ["followup"]);
  assert.match(result.messages[0].content, /已经结束/);
  assert.equal(archived, false, "结束后绝不能再归档");
});

test("结束后在对话框打「下一题」也不会出题", async () => {
  const calls: string[] = [];
  const piAgent = { async run() { calls.push("run"); return { action: "followup", reply: "不该走到这里" }; } };
  const result = await handleInterviewFollowup({
    session: session({ status: "completed" }), text: "下一题", piAgent,
  });

  assert.deepEqual(calls, [], "结束后的「下一题」必须拦在模型之前");
  assert.deepEqual(result.messages.map((m) => m.kind), ["followup"]);
  assert.match(result.messages[0].content, /已经结束/);
});

test("面试到时后拒绝迟到回答并直接收尾", async () => {
  const { engine, calls } = makeEngine();
  const expired = session({ startedAt: "2020-01-01T00:00:00.000Z", durationMinutes: 1 });

  const result = await engine.handle(expired, "这是迟到的回答");

  assert.equal(result.session.status, "completed");
  assert.deepEqual(result.messages.map((message) => message.kind), ["summary"]);
  assert.deepEqual(calls, ["listAttempts:s1", "summarize"], "不能再调用点评或归档");
});

test("归档被跳过时用 notice 告知，但点评和标准答案照常给", async () => {
  const { engine } = makeEngine({ archiveResult: { notice: "未写入知识库：一级要点主句不得超过 30 字" } });
  const result = await engine.handle(session(), "我的回答");

  const kinds = result.messages.map((m) => m.kind);
  assert.deepEqual(kinds, ["evaluation", "notice", "answer"]);
  assert.match(result.messages[1].content, /30 字/);
});

test("按钮：下一题只出题，不点评（回答已经即时点评过）", async () => {
  const { engine, calls } = makeEngine();
  const result = await engine.advance(session(), false);

  assert.deepEqual(calls, ["generateQuestion"]);
  assert.equal(result.session.currentQuestion?.title, "下一题？");
  assert.deepEqual(result.messages.map((m) => m.kind), ["question"]);
});

test("按钮：结束会带上本场逐题得分生成总评", async () => {
  const attempts = [{ title: "当前题？", score: 60 }, { title: "上一题？", score: 90 }];
  const { engine, calls } = makeEngine({ attempts, summarizeResult: "你在 JVM 上偏弱" });
  const received = await engine.advance(session({ completedCount: 2 }), true);

  assert.deepEqual(calls, ["listAttempts:s1", "summarize"]);
  assert.equal(received.session.status, "completed");
  assert.equal(received.messages[0].kind, "summary");
  assert.equal(received.messages[0].content, "你在 JVM 上偏弱");
  assert.deepEqual(engine.listAttempts("s1"), attempts, "总评必须能拿到真实得分，否则只能是废话");
});

test("字面兜底：直接打「下一题」「结束」仍然有效，不会被当成回答", async () => {
  const next = makeEngine();
  await next.engine.handle(session(), "下一题");
  assert.deepEqual(next.calls, ["generateQuestion"], "打字「下一题」不能走回答分支");

  const end = makeEngine();
  await end.engine.handle(session(), "结束");
  assert.deepEqual(end.calls, ["listAttempts:s1", "summarize"]);
});

test("归档失败时不产出点评，且不切题", async () => {
  const { engine, calls } = makeEngine({ archiveError: new Error("write failed") });
  const target = session();
  await assert.rejects(() => engine.handle(target, "我的回答"), /write failed/);
  assert.ok(!calls.includes("generateQuestion"), "失败时不该往下走");
  assert.equal(target.currentQuestion?.title, "当前题？");
});

test("书面测评：按钮推进整卷，答完最后一题自动结束", async () => {
  const paper = [{ title: "第一题？", standardAnswer: "a" }, { title: "第二题？", standardAnswer: "b" }];
  const { engine } = makeEngine();
  const base = makeSession({ id: "s1", status: "active", mode: "written", paperQuestions: paper, paperIndex: 0 });

  const first = await engine.advance({ ...base, currentQuestion: paper[0] }, false);
  assert.equal(first.session.currentQuestion?.title, "第二题？");

  const done = await engine.advance(first.session, false);
  assert.equal(done.session.status, "completed");
  assert.equal(done.messages.at(-1)?.kind, "summary");
});
