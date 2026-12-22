import assert from "node:assert/strict";
import test from "node:test";

import { advanceInterview, handleInterviewFollowup, handleInterviewMessage, revealAnswer } from "../../../server/modules/interview/flow.ts";
import { makeSession } from "../../helpers/factories.ts";
import type { Evaluation, SessionWithFocus } from "../../../shared/types.ts";

const QUESTION = { title: "当前题？", standardAnswer: "**锚点**：`短句`\n\n1. **要点**：短句" };

test("旧场次超过原题量限制仍可继续", async () => {
  const result = await advanceInterview({
    session: session({ mode: "interview" }), ending: false, listAttempts: () => [], questionCount: 40,
    agent: {
      async summarize() { throw new Error("不该收尾"); },
      async generateQuestion() { return { ...QUESTION }; },
    },
  });
  assert.equal(result.session.status, "active");
  assert.deepEqual(result.messages.map((message) => message.kind), ["question"]);
});

test("末题归档后自动收尾，总评读取含末题的记录并保留回滚句柄", async () => {
  const attempts: Array<{ title: string; score: number; comment: string }> = [];
  const rollback = async () => {};
  const target = session({ mode: "written", paperQuestions: [QUESTION], paperIndex: 0 });
  const result = await handleInterviewMessage({
    session: target, text: "回答",
    piAgent: { run: async () => ({ action: "answer", evaluation: { score: 83, comment: "末题点评" } }) },
    recordAnswer: async () => { attempts.push({ title: QUESTION.title, score: 83, comment: "末题点评" }); return { rollback }; },
    listAttempts: () => attempts,
    agent: { summarize: async ({ attempts: received }: { attempts: typeof attempts }) => {
      assert.deepEqual(received, [{ title: QUESTION.title, score: 83, comment: "末题点评" }]);
      return "含末题总评";
    } },
  });
  assert.equal(result.session.status, "completed");
  assert.deepEqual(result.messages.map((message) => message.kind), ["evaluation", "answer", "summary"]);
  assert.equal(result.rollbackAnswer, rollback);
});

test("末题生成总评期间取消也回滚归档，不返回可提交结果", async () => {
  const controller = new AbortController();
  let rolledBack = false;
  await assert.rejects(handleInterviewMessage({
    session: session({ mode: "written", paperQuestions: [QUESTION], paperIndex: 0 }), text: "回答", signal: controller.signal,
    piAgent: { run: async () => ({ action: "answer", evaluation: { score: 83, comment: "点评" } }) },
    recordAnswer: async () => ({ rollback: async () => { rolledBack = true; } }),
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
  const recordAnswer = async () => { calls.push("archive"); if (archiveError) throw archiveError; return archiveResult; };
  const listAttempts = (id: string) => { calls.push("listAttempts:" + id); return attempts; };
  const engine = {
    handle: (target: SessionWithFocus, text: string) =>
      handleInterviewMessage({ session: target, text, piAgent, agent, recordAnswer, listAttempts }),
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

test("同一题只计一次分，作答后不能再新增查看答案记录", async () => {
  const { engine, calls } = makeEngine();
  const target = session();
  await engine.handle(target, "第一次作答");
  await engine.handle(target, "补充作答");
  assert.equal(target.completedCount, 1);
  assert.equal(calls.filter((call) => call === "archive").length, 1);
  assert.throws(() => revealAnswer({ session: target, db: {} }), /已经/);
});

test("题目前提被纠正时，历史和答案气泡使用通用参考答案", async () => {
  let savedAnswer: unknown;
  const result = await handleInterviewMessage({
    session: session(), text: "我实际只参与联调",
    piAgent: { run: async () => ({ action: "answer", evaluation: {
      score: 80, comment: "按联调职责评分", correctedStandardAnswer: "先核对双方请求和响应。",
    } }) },
    recordAnswer: async ({ question }: { question: { standardAnswer: string } }) => { savedAnswer = question.standardAnswer; },
  });
  assert.equal(savedAnswer, "先核对双方请求和响应。");
  assert.equal(result.messages.find((message) => message.kind === "answer")?.content, savedAnswer);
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

test("作答前的追问直接答疑，省去整理原话的模型调用", async () => {
  const result = await handleInterviewMessage({
    session: session(),
    text: "那 G1 和 CMS 有啥区别",
    piAgent: { async run() { return { action: "followup", reply: "回收流程不同" }; } },
    agent: { async normalizeFollowup() { assert.fail("追问原话不需要模型改写"); } },
  });

  assert.equal(result.messages[0].content, "回收流程不同");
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
  assert.equal(result.rollbackAnswer, undefined, "追问不产生归档");
});

test("结束后的追问被模型当成回答时也不评分，只回提示", async () => {
  let archived = false;
  const piAgent = { async run() { return { action: "answer", evaluation: { score: 100, comment: "满分" } }; } };
  const result = await handleInterviewFollowup({
    session: session({ status: "completed" }), text: "我的回答", piAgent,
    recordAnswer: async () => { archived = true; return {}; },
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

test("旧场次超过原时间限制仍可作答", async () => {
  const { engine, calls } = makeEngine();
  const expired = session({ startedAt: "2020-01-01T00:00:00.000Z", durationMinutes: 1 });

  const result = await engine.handle(expired, "这是迟到的回答");

  assert.equal(result.session.status, "active");
  assert.ok(result.messages.some((message) => message.kind === "evaluation"));
  assert.ok(calls.length > 0);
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

test("模型拒绝追问时才读取下一个计划考点", async () => {
  const calls: string[] = [];
  const result = await advanceInterview({
    session: session({ mode: "jd", chapterPath: "" }), ending: false,
    prepareNext: async (adaptive: boolean) => { calls.push(adaptive ? "检查追问" : "使用计划"); },
    agent: { generateQuestion: async () => calls.length === 1 ? null : {
      title: "ArrayList 什么时候合适？", topic: "集合", series: "Java", phase: "basics",
    } },
  });
  assert.deepEqual(calls, ["检查追问", "使用计划"]);
  assert.match(result.messages[0].content, /ArrayList/);
  assert.equal((result.messages[0].payload as { category: string }).category, "Java / 集合");
});

test("模型判断问得差不多时自动结束本场并生成总评", async () => {
  const calls: string[] = [];
  const result = await advanceInterview({
    session: session({ mode: "jd", chapterPath: "" }), ending: false, askedQuestionCount: 2,
    listAttempts: () => [{ title: "第一题？", score: 80, comment: "不错" }],
    prepareNext: async () => { calls.push("prepare"); },
    agent: {
      async generateQuestion(args: { allowEnd?: boolean }) { calls.push(`generate:${args.allowEnd}`); return { ended: true, reason: "简历问完" }; },
      async summarize() { calls.push("summarize"); return "本场总评"; },
    },
  });

  assert.equal(result.session.status, "completed");
  assert.ok(result.session.endedAt, "自动结束也要记录结束时间");
  assert.deepEqual(result.messages.map((message) => message.kind), ["summary"]);
  assert.equal(result.messages[0].content, "本场总评");
  assert.deepEqual(calls, ["prepare", "generate:true", "summarize"]);
});

test("暂停中直接结束会把当前暂停时长计入已暂停并清掉暂停起点", async () => {
  const pausedAt = new Date(Date.now() - 5_000).toISOString();
  const result = await advanceInterview({
    session: session({ status: "paused", pausedAt, pausedMs: 1_000 }),
    ending: true, listAttempts: () => [],
    agent: { async summarize() { return "本场总评"; } },
  });

  assert.equal(result.session.status, "completed");
  assert.equal(result.session.pausedAt, null);
  assert.ok(Number(result.session.pausedMs) >= 6_000, "当前这段暂停也要计入 pausedMs");
  assert.ok(result.session.endedAt, "结束后要记录结束时间");
});

test("未问满 2 题或编码面试不向模型开放自动结束", async () => {
  const seen: boolean[] = [];
  await advanceInterview({
    session: session({ mode: "jd", chapterPath: "" }), ending: false, askedQuestionCount: 1,
    agent: { async generateQuestion(args: { allowEnd?: boolean }) { seen.push(Boolean(args.allowEnd)); return { ...QUESTION }; } },
  });
  await advanceInterview({
    session: session({ mode: "coding", chapterPath: "" }), ending: false, askedQuestionCount: 5,
    agent: { async generateQuestion(args: { allowEnd?: boolean }) { seen.push(Boolean(args.allowEnd)); return { ...QUESTION }; } },
  });
  assert.deepEqual(seen, [false, false]);
});
