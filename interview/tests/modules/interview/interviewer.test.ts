import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { InterviewAgent, parseJson } from "../../../server/modules/interview/interviewer.ts";
import { makeSession } from "../../helpers/factories.ts";
import type { SessionWithFocus, TopicSeries } from "../../../shared/types.ts";

/**
 * `InterviewAgent` 走的是裸 HTTP（不是 pi 那条链），所以这里用 fetch 桩接住请求，
 * 而不是 pi 的 fauxProvider。
 */

const TOPICS: TopicSeries[] = [
  { name: "Java", chapters: [{ name: "集合", path: "Java/集合.md" }, { name: "多线程", path: "Java/多线程.md" }] },
  { name: "框架", chapters: [{ name: "spring", path: "框架/spring.md" }] },
];

const JD = "岗位职责：参与 AI 应用落地，熟悉 LangGraph 与 RAG";

test("收到响应头但正文挂起时仍会超时", async (t) => {
  const realTimeout = globalThis.setTimeout;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const streams: ReadableStreamDefaultController[] = [];
  let cleanup = false;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    if (cleanup) throw new Error("test cleanup");
    const body = new ReadableStream({ start(controller) {
      streams.push(controller);
      init.signal!.addEventListener("abort", () => controller.error(new DOMException("timeout", "AbortError")), { once: true });
    } });
    setImmediate(() => t.mock.timers.tick(180_001));
    return new Response(body);
  });
  const agent = new InterviewAgent({ config: { baseUrl: "https://fake.test", apiKey: "test", model: "fake" }, questionIndex: { topics: () => [] } });
  const pending = agent.generatePaper({ session: makeSession(), count: 1 }).then(() => "success", (error: Error) => error.message);
  const outcome = await Promise.race([pending, new Promise<string>((resolve) => realTimeout(() => resolve("still waiting"), 200))]);
  cleanup = true;
  for (const stream of streams) { try { stream.error(new Error("test cleanup")); } catch { /* 已结束 */ } }
  await pending;
  assert.match(outcome, /超时/);
});

test("书面测评全部章节要求归属，并拒绝缺少归属的新题", async () => {
  const session = makeSession({ mode: "written", chapterPath: "" });
  await withStubbedChat({ questions: [{ title: "集合？", prompt: "说明集合", standardAnswer: "答案" }] }, async (agent, body) => {
    await assert.rejects(agent.generatePaper({ session, count: 1 }), /章节归属/);
    assert.match(body().messages[0].content, /topic/);
    assert.match(body().messages[0].content, /集合、多线程/);
  });
  await withStubbedChat({ questions: [{ title: "集合？", prompt: "说明集合", standardAnswer: "答案", topic: "集合" }] }, async (agent) => {
    assert.equal((await agent.generatePaper({ session, count: 1 }))[0].topic, "集合");
  });
});

test("真实面试问法覆盖后续普通题和基于回答的追问", async () => {
  const settings = { full: false, autoArchive: false, level: "senior", project: "mixed", adaptive: true, autoNext: false } as const;
  const session: SessionWithFocus = { ...makeSession({ mode: "jd", settings }), askedQuestions: ["上一场的问题？"] };
  await withStubbedChat(QUESTION_REPLY, async (agent, body) => {
    await agent.generateQuestion({ session });
    assert.match(body().messages[0].content, /每一道题（包括换话题后的问题和面试官的追问）/);
    assert.match(body().messages[0].content, /评分要点只写进标准答案/);
    assert.doesNotMatch(body().messages[0].content, /候选人定位是应届生或初级工程师/);
  });
  await withStubbedChat({ followup: false }, async (agent, body) => {
    const hr: SessionWithFocus = { ...session, mode: "hr", adaptiveContext: {
      question: "你们怎么一起分工？", answer: "我负责接口，按需求分给两位同事。", depth: 1,
    } };
    assert.equal(await agent.generateQuestion({ session: hr }), null);
    assert.match(body().messages[1].content, /按需求分给两位同事/);
    assert.match(body().messages[0].content, /已经达到当前等级/);
  });
});

test("各类出题把答题框架交给模型判断，并保留返回值", async () => {
  const base = { title: "在星辰系统里如何加锁？", prompt: "在星辰系统里如何加锁？", standardAnswer: "**锚点**：`顺序`", framework: "process" };
  await withStubbedChat(base, async (agent, body) => {
    assert.equal((await agent.generateQuestion({ session: makeSession() }))?.framework, "process");
    assert.match(body().messages[0].content, /framework.*process.*tradeoff.*story/s);
  });
  await withStubbedChat(base, async (agent, body) => {
    assert.equal((await agent.generateQuestion({ session: makeSession({ mode: "hr" }) }))?.framework, "process");
    assert.match(body().messages[0].content, /framework/);
  });
  await withStubbedChat(base, async (agent, body) => {
    assert.equal((await agent.generateQuestion({ session: makeSession({ mode: "coding", settings: {
      full: false, autoArchive: false, level: "junior", project: "mixed", adaptive: false, autoNext: false,
    } }) }))?.framework, "process");
    assert.match(body().messages[0].content, /framework/);
  });
  await withStubbedChat({ questions: [base] }, async (agent, body) => {
    assert.equal((await agent.generatePaper({ session: makeSession(), count: 1 }))[0].framework, "process");
    assert.match(body().messages[0].content, /framework/);
  });
});

test("完整技术模拟以完整问题为题干，不展示模型另写的泛化提示", async () => {
  const session = makeSession({ mode: "interview", settings: {
    full: true, autoArchive: false, level: "junior", project: "mixed", adaptive: true, autoNext: false,
  } });
  const question = { title: "Spring 的单例 Bean 在什么情况下会出现线程安全问题？",
    prompt: "请用一到两分钟说明原因。", standardAnswer: "共享可变状态", topic: "spring", series: "框架", framework: "conclusion" };
  await withStubbedChat(question, async (agent) => {
    const result = await agent.generateQuestion({ session });
    assert.equal(result.prompt, question.title);
    assert.equal(result.topic, "spring");
  });
  await withSequence([JSON.stringify({ ...question, title: "原因是什么？" }), JSON.stringify(question)], async (agent) => {
    assert.equal((await agent.generateQuestion({ session })).prompt, question.title);
    assert.equal(bodies.length, 2);
    assert.match(String(lastBody().messages[1].content), /明确指出考察对象/);
  });
});

test("出题漏掉框架时由模型补选；补选仍无效则明确失败", async () => {
  await withSequence([JSON.stringify(QUESTION_REPLY), JSON.stringify({ framework: "process" })], async (agent) => {
    assert.equal((await agent.generateQuestion({ session: makeSession() }))?.framework, "process");
    assert.equal(bodies.length, 2, "只补选框架，不重出整道题");
  });
  await withSequence([JSON.stringify(QUESTION_REPLY), JSON.stringify({ framework: "unknown" })], async (agent) => {
    await assert.rejects(agent.generateQuestion({ session: makeSession() }), /未能判断答题框架/);
    assert.equal(bodies.length, 3, "无效框架应再向模型确认一次");
  });
});

test("编码专项按难度选 Hot 100，完整编码模拟下一题轮到 SQL", async () => {
  const settings = { full: false, level: "junior", autoArchive: false, project: "mixed", adaptive: false, autoNext: false, codingDifficulty: "easy", codingType: "algorithm" } as const;
  const session = makeSession({ mode: "coding", settings });
  const response = { title: "搜索插入位置？", prompt: "给定有序数组，查找插入位置。", standardAnswer: "二分" };
  await withStubbedChat(response, async (agent, body) => {
    const question = await agent.generateQuestion({ session });
    assert.match(question.prompt, /Hot 100 #35/);
    assert.match(question.prompt, /leetcode\.com\/problems\/search-insert-position\//);
    assert.match(body().messages[0].content, /easy/);
  });
  await withStubbedChat(response, async (agent, body) => {
    const full: SessionWithFocus = { ...session, settings: { ...settings, full: true }, codingIndex: 1 };
    const question = await agent.generateQuestion({ session: full });
    assert.equal(question.topic, "SQL");
    assert.match(body().messages[0].content, /sql/);
  });
});

test("专项综合提纲覆盖技能与项目，出题按本轮技能考点使用知识题口径", async () => {
  const session = makeSession({ mode: "jd", resumeFocus: "mixed", resumeExcerpt: "专业技能：Java。项目经历：任务系统。" });
  await withStubbedChat({ focuses: [] }, async (agent, body) => {
    await agent.outlineResume({ session });
    assert.match(body().messages[0].content, /熟悉的基础题热身/);
    assert.doesNotMatch(body().messages[0].content, /18 条/);
  });
  await withStubbedChat(QUESTION_REPLY, async (agent, body) => {
    const focused: SessionWithFocus = { ...session, nextFocus: {
      label: "Java 集合", phase: "basics", index: 1, total: 2,
    } };
    await agent.generateQuestion({ session: focused });
    assert.match(body().messages[0].content, /专项综合练习/);
    assert.match(body().messages[0].content, /标准答案讲清这个知识点本身/);
    assert.doesNotMatch(body().messages[0].content, /本次只考察候选人简历/);
  });
});

test("完整技术模拟跨知识分类出题，归档目录不限制面试范围", async () => {
  const session = makeSession({ mode: "interview", series: "完整模拟", chapterPath: "", settings: {
    full: true, level: "junior", autoArchive: false, project: "mixed", adaptive: true, autoNext: false,
  } });
  await withStubbedChat({ ...QUESTION_REPLY, series: "框架", topic: "spring" }, async (agent, body) => {
    const question = await agent.generateQuestion({ session });
    assert.equal(question.series, "框架");
    const prompt = body().messages[0].content;
    assert.match(prompt, /独立完整模拟/);
    assert.match(prompt, /Java：集合、多线程/);
    assert.match(prompt, /框架：spring/);
    assert.doesNotMatch(prompt, /围绕「完整模拟」这个方向/);
  });
});

test("判重与章节匹配要留足输出预算（64 会被推理型模型整个花在思考上，正文为空）", async () => {
  await withStubbedChat({ kind: "new" }, async (agent, body) => {
    await agent.judgeDuplicate({ title: "题？", candidates: [{ id: "q1", title: "题？" }] });
    const tokens = Number((body() as ChatBody & { max_tokens?: number }).max_tokens);
    assert.ok(tokens >= 256, `判重的 max_tokens 应当 ≥256，实际 ${tokens}`);
  });
  await withStubbedChat({ chapter: "集合" }, async (agent, body) => {
    await agent.matchChapter({ topic: "集合", series: "Java", chapters: ["集合", "多线程"] });
    const tokens = Number((body() as ChatBody & { max_tokens?: number }).max_tokens);
    assert.ok(tokens >= 256, `章节匹配的 max_tokens 应当 ≥256，实际 ${tokens}`);
  });
});
const ANSWER = "1. **要点**：短句";

/** 一次请求里我们关心的部分：发给模型的 messages */
interface ChatBody {
  messages: Array<{ role: string; content: string }>;
}

let bodies: ChatBody[] = [];

/** 取最后一次请求体；没发过请求说明用例本身写错了 */
function lastBody(): ChatBody {
  const body = bodies.at(-1);
  assert.ok(body, "应当发过至少一次请求");
  return body;
}

type Responder = (call: number, url: string) => Response | Promise<Response>;
type Scenario = (agent: InterviewAgent, lastBody: () => ChatBody) => Promise<void>;
interface FetchOptions { baseUrl?: string; topics?: TopicSeries[] }

/** 换掉 fetch 跑一段，跑完还原；调用记录进 `bodies` */
async function withFetch(
  respond: Responder,
  run: Scenario,
  { baseUrl = "https://x.test/v1", topics = TOPICS }: FetchOptions = {},
): Promise<void> {
  const previousFetch = globalThis.fetch;
  bodies = [];
  globalThis.fetch = async (input, init) => {
    bodies.push(JSON.parse(String(init?.body ?? "{}")) as ChatBody);
    return respond(bodies.length - 1, String(input));
  };
  try {
    const agent = new InterviewAgent({ config: { baseUrl, apiKey: "k", model: "m" }, questionIndex: { topics: () => topics } });
    await run(agent, lastBody);
  } finally { globalThis.fetch = previousFetch; }
}

const replyWith = (content: string): Response =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });

/** 桩固定回同一个 JSON 结果 */
function withStubbedChat(reply: unknown, run: Scenario, options?: FetchOptions): Promise<void> {
  // 常规出题桩模拟模型遵守 schema；缺字段的回退路径另用 withSequence 单独测。
  const withFramework = (value: any): any => value && typeof value === "object" && value.title && value.prompt && !("framework" in value)
    ? { ...value, framework: "conclusion" } : value;
  const shaped = reply && typeof reply === "object" && Array.isArray((reply as any).questions)
    ? { ...reply, questions: (reply as any).questions.map(withFramework) } : withFramework(reply);
  const content = JSON.stringify(shaped);
  return withFetch(async () => replyWith(content), run, options);
}

/** 桩按次序回不同的 content，用完之后一直重复最后一个 */
function withSequence(contents: string[], run: Scenario): Promise<void> {
  return withFetch(async (call) => replyWith(contents[Math.min(call, contents.length - 1)]), run);
}

/** 一道普通题目的返回，绝大多数用例只关心提示词，不关心返回体 */
const QUESTION_REPLY = { title: "题？", prompt: "题？", standardAnswer: ANSWER, topic: "x" };

// ============ 提示词按会话形态分派 ============

/**
 * 一行一个形态：`has` 是必须出现的关键约束，`hasNot` 是不该出现的。
 *
 * 断言打在系统提示词上，所以改措辞时这里会红 —— 有意为之：
 * 这些句子本身就是给模型的行为约束，掉了等于功能掉了。
 */
interface PromptCase {
  name: string;
  session: Partial<SessionWithFocus>;
  has: RegExp[];
  hasNot?: RegExp[];
}

const PROMPT_CASES: PromptCase[] = [
  {
    name: "岗位定制：列出各分类已有章节，要求优先复用而不是另造近义章节",
    session: { mode: "jd", series: "岗位定制", chapterPath: "", jdExcerpt: JD },
    has: [/各分类已有章节/, /- Java：集合、多线程/, /不要合并两章造一个新名字/],
    hasNot: [/JVM 调优/],
  },
  {
    name: "人事面试：按行为面口径出题，答案写成一段口语而不是分点笔记",
    session: { mode: "hr", series: "基础知识", chapterPath: "基础知识/协作交流.md" },
    has: [/人事面试/, /第一人称/, /不分点/],
    hasNot: [/各分类已有章节/],
  },
  {
    name: "标准答案要求第一人称，禁止写成站在文档外讲解的旁白",
    session: { mode: "interview", series: "Java", chapterPath: "Java/JVM.md" },
    has: [/第一人称/, /旁白/, /不要出现“简历”/],
  },
  {
    name: "选「全部」：按岗位普遍要求出题，不受已有章节限制，库里没有的可新建 topic",
    session: { mode: "interview", series: "Java", chapterPath: "" },
    has: [/岗位上普遍要求的技能/, /不受已有章节限制/, /新建一个 topic/, /别为了新而新/, /本分类已有章节/],
    hasNot: [/岗位定制/],
  },
  {
    name: "选「全部」时列的是本分类的章节，不是全库的分类（否则题会归到别的分类去）",
    session: { mode: "interview", series: "Java", chapterPath: "" },
    has: [/本分类已有章节（能归进去就归进去）：集合、多线程/],
    hasNot: [/spring/],
  },
  {
    name: "指定了具体章节时围绕那一章，不出现「不受已有章节限制」",
    session: { mode: "interview", series: "Java", chapterPath: "Java/集合.md" },
    has: [/围绕指定章节/],
    hasNot: [/不受已有章节限制/],
  },
];

for (const { name, session, has, hasNot = [] } of PROMPT_CASES) {
  test(`提示词：${name}`, async () => {
    await withStubbedChat(QUESTION_REPLY, async (agent) => {
      await agent.generateQuestion({ session: makeSession({ resumeExcerpt: "简历", skillSnapshot: "", ...session }) });
      const system = String(lastBody().messages[0].content);
      for (const pattern of has) assert.match(system, pattern);
      for (const pattern of hasNot) assert.doesNotMatch(system, pattern);
    });
  });
}

test("提示词：笔试出题同样要求第一人称、不要旁白", async () => {
  await withStubbedChat({ questions: [{ title: "题？", prompt: "题？", standardAnswer: ANSWER }] }, async (agent) => {
    await agent.generatePaper({
      session: makeSession({ series: "Java", chapterPath: "Java/JVM.md", resumeExcerpt: "简历", skillSnapshot: "", nextFocuses: [], askedQuestions: [] }),
      count: 1,
    });
    const system = String(lastBody().messages[0].content);
    assert.match(system, /第一人称/);
    assert.match(system, /旁白/);
    assert.match(system, /应届生或初级工程师/);
  });
});

test("提示词：出题面向应届生和初级工程师，不考源码和复杂架构", async () => {
  await withStubbedChat(QUESTION_REPLY, async (agent) => {
    await agent.generateQuestion({
      session: makeSession({ series: "Java", chapterPath: "Java/集合.md", resumeExcerpt: "简历", skillSnapshot: "" }),
    });
    const system = String(lastBody().messages[0].content);
    assert.match(system, /应届生或初级工程师/);
    assert.match(system, /能通过大部分校招/);
    assert.match(system, /不考源码级实现/);
  });
});

// ============ 会话数据怎么进提示词 ============

test("选了目标 JD 时提示词带上它；没选时不带", async () => {
  await withStubbedChat(QUESTION_REPLY, async (agent) => {
    const base = { series: "Java", chapterPath: "Java/JVM.md", mode: "interview", resumeExcerpt: "简历", skillSnapshot: "" };
    await agent.generateQuestion({ session: makeSession({ ...base, jdExcerpt: JD }) });
    assert.match(JSON.stringify(lastBody().messages), /LangGraph/, "JD 正文要进提示词");

    // 系统提示词里始终有一句「给了目标岗位 JD 时…」的条件指令，
    // 这里要断言的是 JD 正文没被塞进去，不是那句指令。
    await agent.generateQuestion({ session: makeSession({ ...base, jdExcerpt: "" }) });
    assert.ok(!JSON.stringify(lastBody().messages).includes("LangGraph"), "没选就不该把 JD 正文塞进去");
  });
});

test("简历深挖：不选目标岗位时不注入 JD，只按所选板块出题", async () => {
  await withStubbedChat(QUESTION_REPLY, async (agent) => {
    await agent.generateQuestion({
      session: makeSession({
        mode: "jd", series: "岗位定制", chapterPath: "", jdPath: "", jdExcerpt: JD,
        resumeFocus: "project", resumeExcerpt: "简历", skillSnapshot: "",
      }),
    });
    const messages = lastBody().messages;
    assert.ok(!JSON.stringify(messages).includes("LangGraph"), "简历深挖不该带 JD 正文");
    assert.match(String(messages[0].content), /实习与项目经历/, "项目方向要限定在实习/项目板块");
    assert.match(String(messages[0].content), /一次只问一件事/, "一题只推进一件事，别把评估/做法/取舍挤在一问里");
    assert.match(String(messages[0].content), /假设场景/, "问经历不许用假设场景顶替真实做过的那一次");
  });
});

test("目标是「简历深挖」文件时同样不注入 JD，技能方向要出八股题", async () => {
  await withStubbedChat(QUESTION_REPLY, async (agent) => {
    await agent.generateQuestion({
      session: makeSession({
        mode: "jd", series: "岗位定制", chapterPath: "",
        jdPath: "resume/zhangsan/jobs/简历深挖.md", jdExcerpt: JD, resumeFocus: "skill",
        resumeExcerpt: "简历", skillSnapshot: "",
      }),
    });
    const messages = lastBody().messages;
    assert.ok(!JSON.stringify(messages).includes("LangGraph"), "「简历深挖」文件不是真 JD，不能注入");
    const system = String(messages[0].content);
    assert.match(system, /专业技能/);
    assert.match(system, /八股题/, "技能方向必须明确出八股题");
    assert.match(system, /考原理/, "技能方向要考原理而不是用法清单");
    assert.match(system, /不要问具体项目经历/, "技能方向不能滑回项目经历");
    assert.match(system, /不绑定具体项目经历/);
  });
});

test("选了具体岗位时仍注入 JD，按岗位正常出题（不再按方向圈定板块）", async () => {
  await withStubbedChat(QUESTION_REPLY, async (agent) => {
    await agent.generateQuestion({
      session: makeSession({
        mode: "jd", series: "岗位定制", chapterPath: "",
        jdPath: "resume/zhangsan/jobs/AI应用.md", jdExcerpt: JD, resumeFocus: "project",
        resumeExcerpt: "简历", skillSnapshot: "",
      }),
    });
    const messages = lastBody().messages;
    assert.match(JSON.stringify(messages), /LangGraph/, "具体岗位的 JD 正文要进提示词");
    assert.ok(!/只考察候选人简历里的/.test(String(messages[0].content)), "具体岗位不该再用方向圈定板块");
  });
});

test("岗位定制第一阶段考八股：只考知识点本身，不套项目经历", async () => {
  await withStubbedChat(QUESTION_REPLY, async (agent) => {
    await agent.generateQuestion({
      session: makeSession({
        mode: "jd", series: "岗位定制", chapterPath: "",
        jdPath: "resume/zhangsan/jobs/AI应用.md", jdExcerpt: JD,
        resumeExcerpt: "简历", skillSnapshot: "",
        nextFocus: { label: "HashMap 扩容机制", phase: "basics", section: "基础知识", intent: "考原理", index: 1, total: 12, round: 1 },
      }),
    });
    const system = String(lastBody().messages[0].content);
    assert.match(system, /八股题/);
    assert.match(system, /不问项目经历|不要绑定具体项目经历/);
    assert.match(String(lastBody().messages[1].content), /基础知识（八股）/);
  });
});

test("岗位定制最后阶段考看法：问技术趋势与判断，不考具体语法", async () => {
  await withStubbedChat(QUESTION_REPLY, async (agent) => {
    await agent.generateQuestion({
      session: makeSession({
        mode: "jd", series: "岗位定制", chapterPath: "",
        jdPath: "resume/zhangsan/jobs/AI应用.md", jdExcerpt: JD,
        resumeExcerpt: "简历", skillSnapshot: "",
        nextFocus: { label: "怎么看 AI 应用开发的边界", phase: "view", section: "看法", intent: "考表达", index: 12, total: 12, round: 1 },
      }),
    });
    const system = String(lastBody().messages[0].content);
    assert.match(system, /出一道看法题/);
    assert.match(system, /技术趋势|做事方式的判断/);
    assert.match(system, /先亮观点/);
  });
});

test("二次优化标准答案：按用户要求改，锚点格式保持不变", async () => {
  await withStubbedChat({ standardAnswer: "**锚点**：扩容翻倍\n1. **要点**：更短" }, async (agent) => {
    const content = await agent.optimizeAnswer({
      title: "HashMap 扩容", answer: "**锚点**：`旧口诀`\n1. **旧**：很长的一段", instruction: "更短一点",
    });
    const messages = lastBody().messages;
    assert.match(String(messages[0].content), /严格按用户这次的修改要求改/);
    assert.match(String(messages[1].content), /更短一点/);
    assert.match(String(messages[1].content), /HashMap 扩容/);
    assert.equal(content, "**锚点**：`扩容翻倍`\n1. **要点**：更短", "模型漏了反引号要补回来");
  });
});

test("项目题先固定题干，再用命中的底稿修正参考答案", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "interview-facts-"));
  const resumePath = path.join(root, "临时简历.md");
  const factsDir = path.join(root, "面试准备", "项目事实");
  fs.mkdirSync(factsDir, { recursive: true });
  fs.writeFileSync(resumePath, "# 简历");
  fs.writeFileSync(path.join(factsDir, "项目A.md"), "# 项目A\n\n## 事实速查（答案生成用）\n\n匹配词：项目A、proj-a\n\n- 真实事实：用 Redis 锁\n");
  const projectSession = () => makeSession({
    mode: "jd", jdPath: "resume/zhangsan/jobs/AI应用.md", jdExcerpt: "", resumeFocus: "project",
    resumePath, resumeExcerpt: "简历",
    nextFocus: { label: "项目A 怎么做的", anchor: "项目A", phase: "project", section: "项目经历", index: 1, total: 2, round: 1 },
  });
  const draftQuestion = JSON.stringify({ title: "项目A 的并发请求怎么处理？", prompt: "项目A 的并发请求怎么处理？", standardAnswer: ANSWER, topic: "项目经历", framework: "conclusion" });
  const groundedAnswer = "**锚点**：`锁`\n1. **锁**：Redis";
  try {
    await withSequence([draftQuestion, JSON.stringify({ title: "泄露底稿的题干？", standardAnswer: groundedAnswer })], async (agent) => {
      const result = await agent.generateQuestion({ session: projectSession() });
      assert.equal(result.title, "项目A 的并发请求怎么处理？");
      assert.equal(result.standardAnswer, groundedAnswer);
      assert.doesNotMatch(String(bodies[0].messages.map(({ content }) => content).join("\n")), /用 Redis 锁/);
      assert.match(String(lastBody().messages[1].content), /真实事实：用 Redis 锁/);
    });
    // 八股题不提供项目资料目录
    await withStubbedChat(QUESTION_REPLY, async (agent, body) => {
      const session = makeSession({
        mode: "jd", jdPath: "resume/zhangsan/jobs/AI应用.md", jdExcerpt: "", resumeFocus: "project",
        resumePath, resumeExcerpt: "简历",
        nextFocus: { label: "项目A 的原理", anchor: "项目A", phase: "basics", section: "专业技能", index: 1, total: 2, round: 1 },
      });
      await agent.generateQuestion({ session });
      assert.doesNotMatch(String(body().messages[0].content), /可查阅的项目资料/);
    });
    // 优化项目题也强制注入；没有 phase 的优化仍由模型决定是否查阅
    await withStubbedChat({ standardAnswer: "**锚点**：`锁`\n1. **锁**：Redis" }, async (agent, body) => {
      const content = await agent.optimizeAnswer({ title: "项目A 里怎么加锁？", answer: "旧答案", instruction: "更精简", resumePath, phase: "project" });
      assert.doesNotMatch(String(body().messages[0].content), /可查阅的项目资料/);
      assert.match(String(body().messages[1].content), /【项目事实 · 项目A】/);
      assert.match(String(body().messages[1].content), /真实事实：用 Redis 锁/);
      assert.equal(content, "**锚点**：`锁`\n1. **锁**：Redis");
    });
    await withSequence([JSON.stringify({ readProject: "项目A" }), JSON.stringify({ standardAnswer: "**锚点**：`锁`\n1. **锁**：Redis" })], async (agent) => {
      const content = await agent.optimizeAnswer({ title: "项目A 里怎么加锁？", answer: "旧答案", instruction: "更精简", resumePath });
      assert.match(String(lastBody().messages[1].content), /【已查阅项目事实 · 项目A】/);
      assert.equal(content, "**锚点**：`锁`\n1. **锁**：Redis");
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("优化答案带简历：按题目类型切片，看法/未分类发完整简历", async () => {
  const resume = "## 个人优势\n学习快\n\n## 专业技能\nJava、Redis\n\n## 实习经历\n星辰科技\n\n## 项目经历\nFlowMind\n\n## 教育经历\n某大学";
  await withStubbedChat({ standardAnswer: "**锚点**：`x`\n1. **要**：点" }, async (agent) => {
    await agent.optimizeAnswer({ title: "HashMap 扩容原理", answer: "旧", instruction: "精简", resumeExcerpt: resume, phase: "basics" });
    const user = String(lastBody().messages[1].content);
    assert.match(user, /Java、Redis/, "八股题带专业技能");
    assert.doesNotMatch(user, /FlowMind/, "八股题不带项目经历");
    assert.doesNotMatch(user, /学习快/, "八股题不带个人优势");
  });
  await withStubbedChat({ standardAnswer: "**锚点**：`x`\n1. **要**：点" }, async (agent) => {
    await agent.optimizeAnswer({ title: "FlowMind 怎么做校验", answer: "旧", instruction: "精简", resumeExcerpt: resume, phase: "project" });
    const user = String(lastBody().messages[1].content);
    assert.match(user, /星辰科技/, "项目题带实习经历");
    assert.match(user, /FlowMind/);
    assert.doesNotMatch(user, /学习快/);
  });
  await withStubbedChat({ standardAnswer: "**锚点**：`x`\n1. **要**：点" }, async (agent) => {
    await agent.optimizeAnswer({ title: "你怎么看 AI 对后端的影响", answer: "旧", instruction: "精简", resumeExcerpt: resume, phase: "view" });
    const user = String(lastBody().messages[1].content);
    assert.match(user, /学习快/, "看法题发完整简历");
    assert.match(user, /某大学/);
  });
});

test("二次优化追问回应：带上原回应与修改要求", async () => {
  await withStubbedChat({ reply: "更短的回应" }, async (agent) => {
    const content = await agent.optimizeFollowup({
      question: "什么是幂等", answer: "很长的回应", instruction: "一句话说完",
    });
    const user = String(lastBody().messages[1].content);
    assert.match(user, /很长的回应/);
    assert.match(user, /一句话说完/);
    assert.equal(content, "更短的回应");
  });
});

test("二次优化点评：只改评语，不生成新分数", async () => {
  await withStubbedChat({ comment: "重点答对了，补充边界即可。" }, async (agent) => {
    const content = await agent.optimizeEvaluation({
      question: "HashMap 为什么线程不安全？", rawAnswer: "会有并发问题", comment: "回答较笼统", score: 65, instruction: "更简短",
    });
    const prompt = JSON.stringify(lastBody().messages);
    assert.match(prompt, /65/);
    assert.match(prompt, /会有并发问题/);
    assert.match(prompt, /更简短/);
    assert.equal(content, "重点答对了，补充边界即可。");
  });
});

test("岗位定制的提纲按 基础八股 → 项目经历 → 看法 三段拆", async () => {
  await withStubbedChat({ focuses: [] }, async (agent) => {
    await agent.outlineResume({
      session: makeSession({
        mode: "jd", jdPath: "resume/zhangsan/jobs/AI应用.md", jdExcerpt: JD,
        resumeFocus: "skill", resumeExcerpt: "简历",
      }),
    });
    const prompt = JSON.stringify(lastBody().messages);
    assert.match(prompt, /基础知识（phase=basics）/);
    assert.match(prompt, /顺序必须按「基础知识 → 项目经历 → 看法」/);
    assert.match(prompt, /LangGraph/, "岗位提纲要带 JD");
  });
});

test("简历深挖的考点提纲只拆所选板块，且不带 JD", async () => {
  await withStubbedChat({ focuses: [] }, async (agent) => {
    await agent.outlineResume({
      session: makeSession({
        mode: "jd", jdPath: "", jdExcerpt: JD, resumeFocus: "skill", resumeExcerpt: "简历",
      }),
    });
    const messages = lastBody().messages;
    assert.match(JSON.stringify(messages), /只拆「专业技能」板块/);
    assert.ok(!JSON.stringify(messages).includes("LangGraph"), "简历深挖的提纲不该带 JD");
  });
});

test("总评的提示词同样带上目标 JD，并要求简短、方便记忆", async () => {
  await withStubbedChat({ level: "合格偏上", comment: "基础够用，项目细节偏浅", weak: "并发", next: "多练" }, async (agent) => {
    const summary = await agent.summarize({
      session: makeSession({ series: "Java", chapterPath: "Java/JVM.md", completedCount: 1, jdExcerpt: JD, skillSnapshot: "" }),
      attempts: [{ title: "题？", score: 60, comment: "点评" }],
    });
    const messages = JSON.stringify(lastBody().messages);
    assert.match(messages, /LangGraph/, "JD 正文要进总评提示词");
    assert.match(messages, /尽量简洁/);
    assert.match(messages, /最多 3 个知识点/);
    assert.match(messages, /最多 3 条/);
    assert.match(messages, /不要逐题复述点评/);
    assert.equal(summary, "**本场场均分**：60/100（1 题）\n**整体评价**：合格偏上——基础够用，项目细节偏浅\n**薄弱**：并发\n**下一场重点**：多练");
  });
});

test("开放自动结束时把本场进度（已作答点评、查看答案、跳过）附给出题模型", async () => {
  const session: SessionWithFocus = {
    ...makeSession({ mode: "jd", chapterPath: "", settings: { full: false, autoArchive: false, level: "junior", project: "mixed", adaptive: false, autoNext: false } }),
    askedQuestions: ["第一题？"],
    progress: [
      { title: "第一题？", status: "answered", score: 82, comment: "区别讲清了，场景选型偏笼统" },
      { title: "第二题？", status: "viewed" },
      { title: "第三题？", status: "skipped" },
    ],
  };
  await withStubbedChat(QUESTION_REPLY, async (agent) => {
    await agent.generateQuestion({ session, allowEnd: true });
    const user = String(lastBody().messages[1].content);
    assert.match(user, /本场进度/);
    assert.match(user, /第一题？——已作答 82\/100：区别讲清了，场景选型偏笼统/);
    assert.match(user, /第二题？——直接查看答案（视为不会）/);
    assert.match(user, /第三题？——跳过（未作答）/);
  });
  await withStubbedChat(QUESTION_REPLY, async (agent) => {
    await agent.generateQuestion({ session, allowEnd: false });
    assert.doesNotMatch(String(lastBody().messages[1].content), /本场进度/);
  });
});

test("标准答案要按面试场景口述，并强调方便记忆", async () => {
  await withStubbedChat(QUESTION_REPLY, async (agent) => {
    await agent.generateQuestion({
      session: makeSession({
        mode: "jd", series: "岗位定制", chapterPath: "", jdPath: "", resumeFocus: "project",
        resumeExcerpt: "简历", skillSnapshot: "",
      }),
    });
    assert.match(String(lastBody().messages[0].content), /背景一句 → 我的做法/);
    assert.match(String(lastBody().messages[0].content), /方便记忆/);
  });
  await withStubbedChat(QUESTION_REPLY, async (agent) => {
    await agent.generateQuestion({
      session: makeSession({
        mode: "jd", series: "岗位定制", chapterPath: "", jdPath: "", resumeFocus: "skill",
        resumeExcerpt: "简历", skillSnapshot: "",
      }),
    });
    assert.match(String(lastBody().messages[0].content), /先给结论，再讲 2 到 3 个关键点/);
    assert.match(String(lastBody().messages[0].content), /方便记忆/);
  });
});

test("已问过的题只给标题，且放在最末尾（好让前缀命中缓存）", async () => {
  await withStubbedChat(QUESTION_REPLY, async (agent) => {
    await agent.generateQuestion({
      session: makeSession({
        series: "Java", chapterPath: "Java/JVM.md", mode: "interview", resumeExcerpt: "简历", skillSnapshot: "",
        askedQuestions: ["线上 Full GC 怎么排查？", "Redis 缓存穿透怎么防？"],
      }),
    });
    const user = String(lastBody().messages[1].content);
    assert.match(user, /已经问过的题目/);
    assert.match(user, /- 线上 Full GC 怎么排查？/);
    assert.ok(user.trimEnd().endsWith("- Redis 缓存穿透怎么防？"), "变化的部分要放在最后");
    assert.doesNotMatch(user, /标准答案|answer_excerpt/, "已问清单只给标题：没有答案与摘要");
  });
});

// ============ 出错与重试 ============

test("岗位定制：模型没给 topic 时抛错，而不是带着空 topic 往下走", async () => {
  // 这一条刻意不带 topic —— 其余用例的桩都带着它
  await withStubbedChat({ title: "题？", prompt: "题？", standardAnswer: ANSWER }, async (agent) => {
    await assert.rejects(() => agent.generateQuestion({
      session: makeSession({ mode: "jd", series: "岗位定制", chapterPath: "", resumeExcerpt: "简历", jdExcerpt: JD, skillSnapshot: "" }),
    }), /归属的章节/);
  });
});

test("模型自报的 topic 要原样传出来 —— 归档靠它决定写哪个章节", async () => {
  await withStubbedChat({ ...QUESTION_REPLY, topic: "JVM 调优" }, async (agent) => {
    const question = await agent.generateQuestion({
      session: makeSession({ mode: "jd", series: "岗位定制", chapterPath: "", resumeExcerpt: "简历", jdExcerpt: JD, skillSnapshot: "" }),
    });
    assert.equal(question.topic, "JVM 调优");
  });
});

test("结构不全时再试一次，第二次对了就用第二次的", async () => {
  const calls: number[] = [];
  await withFetch(
    async (call) => {
      calls.push(call);
      return replyWith(call === 0 ? '{"title":"没有问号","standardAnswer":"x"}' : '{"title":"题？","standardAnswer":"一段口语。","framework":"story"}');
    },
    async (agent) => {
      const question = await agent.generateQuestion({
        session: makeSession({ mode: "hr", series: "基础知识", chapterPath: "基础知识/协作交流.md", resumeExcerpt: "简历", skillSnapshot: "" }),
      });
      assert.equal(question.title, "题？");
    },
  );
  assert.equal(calls.length, 2, "第一次结构不全应当再试一次");
});

test("网络不可用时给出可读提示，而不是把 fetch failed 甩给用户", async () => {
  await withFetch(
    async () => {
      const error = new TypeError("fetch failed");
      error.cause = { code: "ENOTFOUND" };
      throw error;
    },
    async (agent) => {
      await assert.rejects(
        () => agent.generateQuestion({
          session: makeSession({ mode: "interview", series: "Java", chapterPath: "Java/JVM.md", resumeExcerpt: "简历", skillSnapshot: "" }),
        }),
        (error: unknown) => {
          const message = (error as Error).message;
          assert.match(message, /连不上对话模型服务/);
          // 报错里要带上出问题的那台主机，用户才知道去查哪个地址
          assert.match(message, /api\.deepseek\.com/);
          assert.match(message, /ENOTFOUND/);
          return true;
        },
      );
    },
    { baseUrl: "https://api.deepseek.com/v1" },
  );
});

// ============ JSON 解析 ============

test("JSON 后面又补了一段话（里面还带花括号），也要能解析出来", () => {
  // 真机上遇到的报错：Unexpected non-whitespace character after JSON at position 61
  // —— 取「第一个 { 到最后一个 }」时，把后面那句补充说明里的 `}` 也圈进来了
  const text = '{"action":"answer","reply":"好的，这段不用改"}\n\n补充说明：真改的话，注意 { } 要成对';
  assert.deepEqual(parseJson(text), { action: "answer", reply: "好的，这段不用改" });
});

test("JSON 字符串里的花括号和转义引号，不能把配对带偏", () => {
  const text = '{"html":"<style>.a{color:red}</style>","reply":"他说\\"好\\""}';
  assert.deepEqual(parseJson(text), { html: "<style>.a{color:red}</style>", reply: '他说"好"' });
});

test("```json 包起来、前后带空白，都照常解", () => {
  assert.deepEqual(parseJson('\n```json\n{"a":1}\n```\n'), { a: 1 });
});

test("压根没有对象就报错，别硬编一个空的出来", () => {
  assert.throws(() => parseJson("这段我没法按 JSON 回"), /未返回 JSON/);
});

test("对象没闭合要说清楚，而不是抛一句看不懂的解析错", () => {
  assert.throws(() => parseJson('{"action":"answer"'), /不完整/);
});

test("项目经历题允许基础业务与表字段细节，不编造标准答案", async () => {
  const session = makeSession({ mode: "jd", jdPath: "", resumeFocus: "project" });
  await withStubbedChat({ title: "你负责的模块用了哪些核心表？", standardAnswer: "回答框架", topic: "数据库", framework: "process" }, async (agent, body) => {
    await agent.generateQuestion({ session });
    const system = String((body().messages as Array<{ content: string }>)[0].content);
    assert.match(system, /核心表/);
    assert.match(system, /关键字段/);
    assert.match(system, /允许介绍项目基本信息/);
    assert.match(system, /未知的真实表名/);
  });
});

test("推进下一题时模型可以返回结束信号；未开放结束时不认这个字段", async () => {
  const settings = { full: false, autoArchive: false, level: "junior", project: "mixed", adaptive: true, autoNext: false } as const;
  const practice = makeSession({ mode: "jd", resumeFocus: "mixed", jdPath: "", resumeExcerpt: "简历", skillSnapshot: "", settings });
  await withStubbedChat({ end: true, reason: "简历主要考点已经问完" }, async (agent, body) => {
    const result = await agent.generateQuestion({ session: practice, allowEnd: true });
    assert.deepEqual(result, { ended: true, reason: "简历主要考点已经问完" });
    assert.match(String(body().messages[0].content), /"end":true/);
    assert.match(String(body().messages[0].content), /专项练习/);
  });
  await withStubbedChat({ end: true, reason: "够了" }, async (agent, body) => {
    await assert.rejects(() => agent.generateQuestion({ session: practice, allowEnd: false }), /结构不完整/);
    assert.doesNotMatch(String(body().messages[0].content), /"end":true/);
  });

  const fullSettings = { ...settings, full: true };
  const fullSession = makeSession({ mode: "interview", settings: fullSettings, resumeExcerpt: "简历", skillSnapshot: "" });
  await withStubbedChat({ end: true, reason: "足以得出结论" }, async (agent, body) => {
    const result = await agent.generateQuestion({ session: fullSession, allowEnd: true });
    assert.deepEqual(result, { ended: true, reason: "足以得出结论" });
    assert.match(String(body().messages[0].content), /完整模拟面试/);
    assert.match(String(body().messages[0].content), /"end":true/);
  });
  // 人事面（含完整模拟）走另一条出题分支，也要支持结束信号
  const hrSession = makeSession({ mode: "hr", series: "基础知识", chapterPath: "基础知识/协作交流.md", settings: fullSettings, resumeExcerpt: "简历", skillSnapshot: "" });
  await withStubbedChat({ end: true, reason: "行为面问得差不多" }, async (agent) => {
    const result = await agent.generateQuestion({ session: hrSession, allowEnd: true });
    assert.deepEqual(result, { ended: true, reason: "行为面问得差不多" });
  });
});

test("没有值得深挖的回答时，模型可以退出智能追问", async () => {
  const session: SessionWithFocus = {
    ...makeSession({ mode: "jd", resumeFocus: "mixed", jdPath: "" }),
    adaptiveContext: { question: "ArrayList 的特点？", answer: "有序，能按下标读取。", depth: 1, phase: "basics" },
  };
  await withStubbedChat({ followup: false }, async (agent, body) => {
    assert.equal(await agent.generateQuestion({ session }), null);
    assert.match(body().messages[0].content, /"followup":false/);
    assert.match(body().messages[1].content, /有序，能按下标读取/);
  });
});
