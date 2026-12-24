import { serveRoutes } from "../helpers/api-fixture.ts";
import { DatabaseSync } from "../helpers/memory-database.ts";
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../../server/infra/config/index.ts";
import { API } from "../../shared/routes.ts";
import type { Session } from "../../shared/types.ts";

const { default: routes } = await import("../../server/api/interviews.ts");

test("点评优化先预览再应用，只改评语并同步消息，原分数不变", async (t) => {
  const { agent } = await import("../../server/context.ts");
  const originalOptimize = agent.optimizeEvaluation;
  agent.optimizeEvaluation = async () => "优点明确，下一次补充边界。";
  t.after(() => { agent.optimizeEvaluation = originalOptimize; });
  const attempt = { id: 7, title: "幂等怎么实现？", rawAnswer: "用唯一键", standardAnswer: "参考答案",
    evaluation: JSON.stringify({ score: 72, comment: "回答基本正确" }) };
  const messages = [
    { id: 11, role: "assistant", kind: "question", content: "幂等怎么实现？", payload: null },
    { id: 12, role: "user", kind: "text", content: "用唯一键", payload: null },
    { id: 13, role: "assistant", kind: "evaluation", content: "回答基本正确", payload: attempt.evaluation },
    { id: 14, role: "assistant", kind: "answer", content: "参考答案", payload: null },
  ];
  const writes: string[] = [];
  DatabaseSync.statement = (sql) => {
    if (sql.startsWith("SELECT * FROM sessions")) return { get: () => ({ id: "optimize-test", status: "completed", paper_questions: "[]" }) };
    if (sql.includes("FROM messages") && sql.startsWith("SELECT")) return { all: () => messages };
    if (sql.includes("FROM attempts") && sql.startsWith("SELECT")) return { all: () => [attempt] };
    if (sql.startsWith("UPDATE attempts SET evaluation")) return { run: (value) => { attempt.evaluation = String(value); writes.push("attempt"); } };
    if (sql.startsWith("UPDATE messages SET content=?,payload=?")) return { run: (content, payload, id) => {
      assert.equal(id, 13); messages[2].content = String(content); messages[2].payload = String(payload); writes.push("message");
    } };
    throw new Error(`未预期的查询：${sql}`);
  };
  const base = await serveRoutes(t, routes);
  const endpoint = base + API.interviewOptimize("optimize-test");
  const post = (body: Record<string, unknown>) => fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const preview = await post({ attemptId: 7, target: "evaluation", instruction: "更简洁" });
  assert.equal(preview.status, 200);
  assert.deepEqual(await preview.json(), { content: "优点明确，下一次补充边界。", original: "回答基本正确" });
  assert.deepEqual(writes, [], "预览不能提前写库");
  const stale = await post({ attemptId: 7, target: "evaluation", apply: true, original: "过期内容", content: "改动" });
  assert.equal(stale.status, 409);
  const applied = await post({ attemptId: 7, target: "evaluation", apply: true, original: "回答基本正确", content: "优点明确，下一次补充边界。" });
  assert.equal(applied.status, 200);
  assert.deepEqual(writes, ["attempt", "message"]);
  assert.deepEqual(JSON.parse(attempt.evaluation), { score: 72, comment: "优点明确，下一次补充边界。" });
  assert.equal(messages[2].content, "优点明确，下一次补充边界。");
});

test("优化历史题的答案、点评和追问时使用原题所属项目与候选人澄清", async (t) => {
  const { agent } = await import("../../server/context.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "optimize-project-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const facts = path.join(root, "面试准备", "项目事实");
  fs.mkdirSync(facts, { recursive: true });
  fs.writeFileSync(path.join(facts, "示例项目.md"), "## 事实速查（答案生成用）\n\n- 放宽约束，保留原值。");
  const received: string[] = [];
  for (const method of ["optimizeAnswer", "optimizeEvaluation", "optimizeFollowup"] as const) {
    const original = agent[method];
    agent[method] = async ({ projectContext }) => {
      received.push(projectContext ?? "");
      return "优化结果";
    };
    t.after(() => { Object.assign(agent, { [method]: original }); });
  }
  const attempt = { id: 7, title: "历史记录怎么兼容？", rawAnswer: "放宽约束", standardAnswer: "先回填",
    evaluation: JSON.stringify({ score: 80, comment: "少了回填" }) };
  const messages = [
    { id: 11, role: "assistant", kind: "question", content: "原题的完整题干", payload: JSON.stringify({ phase: "project", category: "我的项目 / 示例项目答题框架" }) },
    { id: 12, role: "user", kind: "text", content: attempt.rawAnswer },
    { id: 13, role: "assistant", kind: "evaluation", content: "少了回填" },
    { id: 14, role: "assistant", kind: "answer", content: "先回填" },
    { id: 15, role: "user", kind: "text", content: "只改字段约束，没有改旧字段值" },
    { id: 16, role: "assistant", kind: "followup", content: "检查回填" },
    { id: 17, role: "assistant", kind: "question", content: "下一道题" },
    { id: 18, role: "user", kind: "text", content: "下一道题的作答" },
  ];
  DatabaseSync.statement = (sql) => {
    if (sql.startsWith("SELECT * FROM sessions")) return { get: () => ({
      id: "historical-project", status: "completed", series: "岗位定制", resume_path: path.join(root, "示例.md"),
      current_question: JSON.stringify({ title: "下一道题" }), paper_questions: "[]",
    }) };
    if (sql.startsWith("SELECT") && sql.includes("FROM messages")) return { all: () => messages };
    if (sql.startsWith("SELECT") && sql.includes("FROM attempts")) return { all: () => [attempt] };
    throw new Error(`未预期的查询：${sql}`);
  };
  const base = await serveRoutes(t, routes);
  for (const target of [{ attemptId: 7 }, { attemptId: 7, target: "evaluation" }, { messageId: 16 }]) {
    const response = await fetch(base + API.interviewOptimize("historical-project"), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...target, instruction: "更准确" }),
    });
    assert.equal(response.status, 200, await response.text());
  }
  assert.equal(received.length, 3);
  for (const context of received) {
    assert.match(context, /放宽约束，保留原值/);
    assert.match(context, /原题的完整题干/);
    assert.match(context, /只改字段约束，没有改旧字段值/);
    assert.doesNotMatch(context, /下一道题/);
  }
});

test("HTTP 暂停后继续恢复 active，并扣除暂停时间", async (t) => {
  let row: Record<string, unknown> = {
    id: "pause-test", status: "active", started_at: new Date().toISOString(),
    duration_minutes: 30, paused_ms: 0,
  };
  DatabaseSync.statement = (sql) => {
    if (sql.startsWith("SELECT * FROM sessions")) return { get: () => row };
    if (sql.startsWith("INSERT INTO sessions")) return { run: (...args) => {
      row = { ...row, status: args[6], paused_at: args[18], paused_ms: args[19] };
    } };
    if (sql.includes("FROM messages")) return { all: () => [] };
    throw new Error(`未预期的查询：${sql}`);
  };
  const base = await serveRoutes(t, routes);
  const paused = await fetch(base + API.interviewPause("pause-test"), { method: "POST" });
  const pauseBody = await paused.json() as { session: Session };
  assert.equal(paused.status, 200, JSON.stringify(pauseBody));
  assert.equal(pauseBody.session.status, "paused");
  assert.ok(pauseBody.session.pausedAt);

  row.paused_at = new Date(Date.now() - 5_000).toISOString();
  const resumed = await fetch(base + API.interviewResume("pause-test"), { method: "POST" });
  const resumeBody = await resumed.json() as { session: Session };
  assert.equal(resumed.status, 200, JSON.stringify(resumeBody));
  assert.equal(resumeBody.session.status, "active");
  assert.equal(resumeBody.session.pausedAt, null);
  assert.ok(Number(resumeBody.session.pausedMs) >= 5_000);
});

test("暂停时可发送、切题或查看未作答题的答案，成功后恢复计时", async (t) => {
  const { piAgent } = await import("../../server/context.ts");
  const originalRun = piAgent.run;
  let failReply = false;
  piAgent.run = async ({ session }) => {
    assert.equal(session.status, "active");
    if (failReply) throw new Error("模型处理失败");
    return { action: "followup", reply: "追问回应" };
  };
  t.after(() => { piAgent.run = originalRun; });
  const pausedAt = new Date(Date.now() - 5_000).toISOString();
  const initial = {
    id: "paused-actions", status: "paused", mode: "written", chapter_path: "",
    started_at: new Date(Date.now() - 60_000).toISOString(),
    paused_at: pausedAt, paused_ms: 1_000, paper_index: 0,
    current_question: JSON.stringify({ title: "第一题？", standardAnswer: "参考答案" }),
    paper_questions: JSON.stringify([{ title: "第一题？" }, { title: "第二题？" }]),
  };
  let row = { ...initial };
  let answered = false;
  let revealCount = 0;
  const writes: string[] = [];
  DatabaseSync.statement = (sql) => {
    if (sql.startsWith("SELECT * FROM sessions")) return { get: () => row };
    if (sql.includes("FROM messages")) return { all: () => [
      { id: 7, role: "assistant", kind: "question", content: "第一题？" },
      ...(answered ? [{ id: 8, role: "assistant", kind: "evaluation", content: "已点评" }] : []),
    ] };
    if (sql.startsWith("INSERT INTO attempts")) return { run: () => { revealCount += 1; return { lastInsertRowid: 1 }; } };
    if (sql.startsWith("INSERT INTO messages")) return { run: (...args) => { writes.push(String(args[2])); } };
    if (sql.startsWith("INSERT INTO sessions")) return { run: (...args) => {
      row = { ...row, status: String(args[6]), paused_at: args[18] as string, paused_ms: Number(args[19]) };
    } };
    throw new Error(`未预期的查询：${sql}`);
  };
  const base = await serveRoutes(t, routes);
  const post = (body: Record<string, unknown>) => fetch(base + API.interviewMessages(initial.id), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ questionMessageId: 7, ...body }),
  });
  for (const [body, error] of [
    [{ action: "next" }, /跳过/],
    [{ action: "reveal", questionMessageId: 6 }, /题目已更新/],
    [{ content: "普通回答", questionMessageId: 6 }, /题目已更新/],
  ] as const) {
    const response = await post(body);
    assert.equal(response.status, 409);
    assert.match(await response.text(), error);
    assert.equal(row.status, "paused");
  }
  answered = true;
  const rejected = await post({ action: "reveal" });
  assert.equal(rejected.status, 409);
  assert.match(await rejected.text(), /已经作答/);
  assert.equal(row.status, "paused");
  assert.equal(revealCount, 0);

  for (const body of [{ action: "next" }, { action: "next", skip: true }, { action: "reveal" }]) {
    row = { ...initial };
    answered = body.action === "next" && !body.skip;
    const response = await post(body);
    const payload = await response.json() as { session: Session };
    assert.equal(response.status, 200, JSON.stringify(payload));
    assert.equal(row.status, "active");
    assert.equal(payload.session.pausedAt, null);
    assert.ok(Number(payload.session.pausedMs) >= 6_000);
    assert.equal(payload.session.currentQuestion?.title, body.action === "next" ? "第二题？" : "第一题？");
  }
  row = { ...initial };
  failReply = true;
  const failure = await post({ content: "这题是什么意思？" });
  assert.equal(failure.status, 502);
  assert.equal(row.status, "paused");

  failReply = false;
  const sent = await post({ content: "这题是什么意思？" });
  const sentPayload = await sent.json() as { session: Session };
  assert.equal(sent.status, 200, JSON.stringify(sentPayload));
  assert.equal(row.status, "active");
  assert.equal(sentPayload.session.pausedAt, null);
  assert.ok(Number(sentPayload.session.pausedMs) >= 6_000);
  assert.deepEqual(writes, ["question", "question", "answer", "text", "followup"]);
  assert.equal(revealCount, 1);
});

test("暂停中的会话可以直接结束并扣除暂停时间", async (t) => {
  const { agent } = await import("../../server/context.ts");
  const originalSummarize = agent.summarize;
  agent.summarize = async () => "本场总评";
  t.after(() => { agent.summarize = originalSummarize; });

  let row: Record<string, unknown> = {
    id: "paused-end", status: "paused", mode: "jd", series: "岗位定制",
    started_at: new Date(Date.now() - 60_000).toISOString(),
    paused_at: new Date(Date.now() - 5_000).toISOString(),
    paused_ms: 1_000, duration_minutes: 0,
    settings: JSON.stringify({ full: false }), paper_questions: "[]",
  };
  DatabaseSync.statement = (sql) => {
    if (sql.startsWith("SELECT * FROM sessions")) return { get: () => row };
    if (sql.startsWith("INSERT INTO sessions")) return { run: (...args) => {
      row = { ...row, status: args[6], paused_at: args[18], paused_ms: args[19] };
    } };
    if (sql.startsWith("INSERT INTO messages")) return { run: () => {} };
    if (sql.startsWith("SELECT") && sql.includes("FROM messages")) return { all: () => [
      { id: 1, role: "assistant", kind: "question", content: "题目？", payload: null },
      { id: 2, role: "assistant", kind: "evaluation", content: "点评", payload: null },
    ] };
    if (sql.startsWith("SELECT") && sql.includes("FROM attempts")) return { all: () => [
      { title: "题目？", evaluation: JSON.stringify({ score: 80, comment: "不错" }) },
    ] };
    throw new Error(`未预期的查询：${sql}`);
  };
  const base = await serveRoutes(t, routes);
  const post = (body: Record<string, unknown>) => fetch(base + API.interviewMessages("paused-end"), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });

  const response = await post({ action: "end" });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const payload = JSON.parse(text) as { session: Session };
  assert.equal(payload.session.status, "completed");
  assert.equal(payload.session.pausedAt, null);
  assert.ok(Number(payload.session.pausedMs) >= 6_000);
});

test("掉线的场次停在最后一次在线时间，继续时扣除离线时段", async (t) => {
  const startedAt = new Date(Date.now() - 3_600_000).toISOString();
  const lastActiveAt = new Date(Date.parse(startedAt) + 600_000).toISOString();
  const row: Record<string, unknown> = { id: "stale-session", status: "active", started_at: startedAt, last_active_at: lastActiveAt };
  DatabaseSync.statement = (sql) => {
    if (sql.startsWith("SELECT * FROM sessions")) return { get: () => row };
    if (sql.startsWith("INSERT INTO sessions")) return { run: (...args) => {
      Object.assign(row, { status: args[6], paused_at: args[18], paused_ms: args[19], last_active_at: args[21] });
    } };
    if (sql.startsWith("UPDATE sessions SET last_active_at")) return { run: (value) => { row.last_active_at = value; } };
    if (sql.includes("FROM messages")) return { all: () => [] };
    throw new Error(`未预期的查询：${sql}`);
  };
  const base = await serveRoutes(t, routes);
  const load = await fetch(base + API.interview("stale-session"));
  const { session } = await load.json();
  assert.equal(session.status, "paused");
  assert.equal(session.pausedAt, lastActiveAt);
  const resume = await fetch(base + API.interviewResume("stale-session"), { method: "POST" });
  const resumed = (await resume.json()).session;
  assert.equal(resumed.status, "active");
  assert.ok(resumed.pausedMs >= 3_000_000);
  const presence = await fetch(base + API.interviewPresence("stale-session"), { method: "POST" });
  assert.equal((await presence.json()).status, "active");
  assert.ok(String(row.last_active_at) > lastActiveAt);
});

test("作答报告保留标准答案，不向题库查询关联", async (t) => {
  DatabaseSync.statement = (sql) => {
    if (sql.startsWith("SELECT * FROM sessions")) return { get: () => ({ id: "report-test", status: "completed" }) };
    if (sql.includes("FROM attempts")) return { all: () => [{
      id: 1, questionTitle: "什么是状态机？", questionId: "", sourcePath: "Java/状态机.md",
      rawAnswer: "我的回答", evaluation: JSON.stringify({ score: 60, comment: "继续练习" }),
      standardAnswer: "**锚点**：`状态定边界`",
    }] };
    if (sql.includes("FROM questions")) throw new Error("报告不应查询题库关联");
    if (sql.includes("FROM messages")) return { all: () => [] };
    throw new Error(`未预期的查询：${sql}`);
  };
  const base = await serveRoutes(t, routes);
  const response = await fetch(base + API.interviewReport("report-test"));
  assert.equal(response.status, 200);
  const report = await response.json() as {
    attempts: Array<{ sourcePath: string; knowledgeUrl: string | null; standardAnswer: string }>;
    archivedCount: number;
  };
  assert.equal(report.attempts[0].sourcePath, "Java/状态机.md");
  assert.equal(report.attempts[0].knowledgeUrl, undefined);
  assert.equal(report.attempts[0].standardAnswer, "**锚点**：`状态定边界`", "历史详情要能拿到标准答案");
  assert.equal(report.archivedCount, undefined);
});

test("仅看参考答案计入出题数，不计入已答和均分", async (t) => {
  DatabaseSync.statement = (sql) => {
    if (sql.startsWith("SELECT * FROM sessions")) return { get: () => ({ id: "reveal-test", status: "completed" }) };
    if (sql.includes("FROM attempts")) return { all: () => [{
      id: 1, questionTitle: "什么是状态机？", rawAnswer: "",
      evaluation: JSON.stringify({ score: null, comment: "仅看参考答案" }),
      standardAnswer: "**锚点**：`状态定边界`", revealed: 1,
    }] };
    if (sql.includes("FROM messages")) return { all: () => [
      { role: "assistant", kind: "question", content: "什么是状态机？" },
      { role: "assistant", kind: "answer", content: "用状态约束操作" },
      { role: "assistant", kind: "question", content: "如何校验操作？" },
    ] };
    throw new Error(`未预期的查询：${sql}`);
  };
  const base = await serveRoutes(t, routes);
  const response = await fetch(base + API.interviewReport("reveal-test"));
  assert.equal(response.status, 200);
  const report = await response.json() as Record<string, unknown>;
  assert.equal(report.questionCount, 2);
  assert.equal(report.answeredCount, 0);
  assert.equal(report.viewedCount, 1);
  assert.equal(report.unansweredCount, 1);
  assert.equal(report.averageScore, null);
  assert.equal(report.archivedCount, undefined);
});

test("追问挂在对应的题目下，但不计入评分与归档", async (t) => {
  DatabaseSync.statement = (sql) => {
    if (sql.startsWith("SELECT * FROM sessions")) return { get: () => ({ id: "followup-test", status: "completed" }) };
    if (sql.includes("FROM attempts")) return { all: () => [{
      id: 1, questionTitle: "什么是幂等？", questionId: "", sourcePath: "Java/状态机.md",
      rawAnswer: "同一段逻辑重复执行结果一致", evaluation: JSON.stringify({ score: 80, comment: "方向对" }),
      standardAnswer: "**锚点**：`重复执行结果不变`", createdAt: "2026-01-01T00:00:03.000Z",
    }] };
    if (sql.includes("FROM questions")) return { get: () => undefined };
    if (sql.includes("FROM messages")) return { all: () => [
      { id: 1, role: "assistant", kind: "question", content: "什么是幂等？", payload: null, createdAt: "2026-01-01T00:00:00.000Z" },
      { id: 2, role: "user", kind: "text", content: "同一段逻辑重复执行结果一致", payload: null, createdAt: "2026-01-01T00:00:01.000Z" },
      { id: 3, role: "assistant", kind: "evaluation", content: "方向对", payload: null, createdAt: "2026-01-01T00:00:02.000Z" },
      { id: 4, role: "assistant", kind: "answer", content: "标准答案", payload: null, createdAt: "2026-01-01T00:00:03.000Z" },
      { id: 5, role: "user", kind: "text", content: "幂等和可重复执行是一回事吗？", payload: null, createdAt: "2026-01-01T00:00:04.000Z" },
      { id: 6, role: "assistant", kind: "followup", content: "两者是包含关系。", payload: null, createdAt: "2026-01-01T00:00:05.000Z" },
    ] };
    throw new Error(`未预期的查询：${sql}`);
  };
  const base = await serveRoutes(t, routes);
  const response = await fetch(base + API.interviewReport("followup-test"));
  assert.equal(response.status, 200);
  const report = await response.json() as {
    attempts: Array<{ followups: Array<{ question: string; answer: string; createdAt?: string }> }>;
    averageScore: number | null; questionCount: number;
  };
  assert.deepEqual(report.attempts[0].followups, [{
    id: 6,
    question: "幂等和可重复执行是一回事吗？",
    answer: "两者是包含关系。",
    createdAt: "2026-01-01T00:00:05.000Z",
  }]);
  assert.equal(report.averageScore, 80);
  assert.equal(report.questionCount, 1);
});

test("删除单题时连同该题的题目、回答、点评与追问一起删掉", async (t) => {
  const message = (id: number, role: string, kind: string, content: string) => ({ id, role, kind, content, payload: null });
  const messages = [
    message(1, "assistant", "question", "第一题"),
    message(2, "user", "text", "第一题的回答"),
    message(3, "assistant", "evaluation", "第一题点评"),
    message(4, "assistant", "answer", "第一题标准答案"),
    message(5, "user", "text", "第一题的追问"),
    message(6, "assistant", "followup", "第一题追问的回答"),
    // 跳过、没作答的题：没有 answer 消息，也不产生 attempt
    message(7, "assistant", "question", "跳过的题"),
    message(8, "assistant", "question", "第二题"),
    message(9, "user", "text", "第二题的回答"),
    message(10, "assistant", "evaluation", "第二题点评"),
    message(11, "assistant", "answer", "第二题标准答案"),
  ];
  const deletedMessages: number[] = [];
  let deletedAttempt: number | null = null;
  DatabaseSync.statement = (sql) => {
    if (sql.startsWith("SELECT * FROM sessions")) return { get: () => ({ id: "delete-attempt-test", status: "completed" }) };
    if (sql.startsWith("SELECT id FROM attempts")) return { all: () => [{ id: 5 }, { id: 9 }] };
    if (sql.startsWith("DELETE FROM messages")) return { run: (id) => { deletedMessages.push(Number(id)); } };
    if (sql.startsWith("DELETE FROM attempts")) return { run: (id) => { deletedAttempt = Number(id); } };
    if (sql.includes("FROM messages")) return { all: () => messages };
    throw new Error(`未预期的查询：${sql}`);
  };
  const base = await serveRoutes(t, routes);
  const response = await fetch(base + API.interviewAttemptDelete("delete-attempt-test", 9), { method: "DELETE" });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  assert.equal(deletedAttempt, 9);
  assert.deepEqual(deletedMessages, [8, 9, 10, 11], "删的是第二题整块，跳过的题和第一题不受影响");
});

test("停止生成：这一轮没在跑时也安全返回", async (t) => {
  DatabaseSync.statement = () => { throw new Error("取消不该查数据库"); };
  const base = await serveRoutes(t, routes);
  const response = await fetch(base + API.interviewCancel("cancel-test"), { method: "POST" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { cancelled: false });
});

test("停止生成只中断同一会话中 ID 完全匹配的请求", async (t) => {
  const { interviewRuns } = await import("../../server/context.ts");
  const id = "cancel-race";
  const controller = new AbortController();
  interviewRuns.set(id, { turnId: "turn-new", controller });
  t.after(() => { interviewRuns.delete(id); });
  const base = await serveRoutes(t, routes);
  const cancel = async (turnId?: string) => {
    const response = await fetch(base + API.interviewCancel(id), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ turnId }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.deepEqual(await cancel("turn-old"), { cancelled: false });
  assert.deepEqual(await cancel(), { cancelled: false });
  assert.equal(controller.signal.aborted, false);
  assert.deepEqual(await cancel("turn-new"), { cancelled: true });
  assert.equal(controller.signal.aborted, true);
});

test("面试结束后不能再点下一题，接口直接拒绝", async (t) => {
  DatabaseSync.statement = (sql) => {
    if (sql.startsWith("SELECT * FROM sessions")) return { get: () => ({
      id: "ended-test", status: "completed", started_at: new Date().toISOString(),
      duration_minutes: 30, paused_ms: 0,
    }) };
    throw new Error(`未预期的查询：${sql}`);
  };
  const base = await serveRoutes(t, routes);
  const response = await fetch(base + API.interviewMessages("ended-test"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "next" }),
  });
  assert.equal(response.status, 409);
  assert.match(await response.text(), /已结束/);
});

test("当前题没回答也没看答案时，不带跳过标记的「下一题」直接拒绝", async (t) => {
  DatabaseSync.statement = (sql) => {
    if (sql.startsWith("SELECT * FROM sessions")) return { get: () => ({
      id: "skip-guard-test", status: "active", started_at: new Date().toISOString(),
      duration_minutes: 30, paused_ms: 0, settings: JSON.stringify({ full: false }),
    }) };
    if (sql.includes("FROM messages")) return { all: () => [
      { kind: "question", content: "悬着的题", payload: null },
    ] };
    throw new Error(`未预期的查询：${sql}`);
  };
  const base = await serveRoutes(t, routes);
  for (const body of [{ action: "next" }, { content: "下一题" }]) {
    const response = await fetch(base + API.interviewMessages("skip-guard-test"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 409);
    assert.match(await response.text(), /跳过/);
  }
});

test("完整模拟确认跳题计为不会，结束后纳入逐题回顾和均分", async (t) => {
  const { agent } = await import("../../server/context.ts");
  const originalSummarize = agent.summarize;
  const paper = [
    { title: "第一题？", standardAnswer: "第一题参考答案" },
    { title: "末题？", standardAnswer: "末题参考答案" },
  ];
  const row = {
    id: "scored-skip", status: "paused", mode: "written", started_at: new Date().toISOString(), chapter_path: "",
    settings: JSON.stringify({ full: true }), current_question: JSON.stringify(paper[0]),
    paper_questions: JSON.stringify(paper), paper_index: 0, completed_count: 0,
  };
  const messages = [{ id: 1, role: "assistant", kind: "question", content: paper[0].title, payload: null as unknown }];
  const attempts: Array<{ id: number; title: string; questionTitle: string; rawAnswer: string; evaluation: string; standardAnswer: string }> = [];
  agent.summarize = async ({ attempts }) => {
    assert.ok(attempts);
    assert.deepEqual(attempts.map(({ score }) => score), [0, 0]);
    return "本场总评";
  };
  t.after(() => { agent.summarize = originalSummarize; });
  DatabaseSync.statement = (sql) => {
    if (sql.startsWith("SELECT * FROM sessions")) return { get: () => row };
    if (sql.includes("FROM messages")) return { all: () => messages };
    if (sql.includes("FROM attempts")) return { all: () => attempts };
    if (sql.startsWith("INSERT INTO attempts")) return { run: (_session, title, rawAnswer, evaluation, _time, _key, standardAnswer) => {
      const id = attempts.length + 1;
      attempts.push({ id, title: String(title), questionTitle: String(title), rawAnswer: String(rawAnswer),
        evaluation: String(evaluation), standardAnswer: String(standardAnswer) });
      return { lastInsertRowid: id };
    } };
    if (sql.startsWith("INSERT INTO sessions")) return { run: (...args) => {
      row.status = String(args[6]);
      row.current_question = String(args[9]);
      row.completed_count = Number(args[10]);
      row.paper_index = Number(args[17]);
    } };
    if (sql.startsWith("INSERT INTO messages")) return { run: (_session, role, kind, content, payload) => {
      messages.push({ id: messages.length + 1, role: String(role), kind: String(kind), content: String(content), payload });
    } };
    throw new Error(`未预期的查询：${sql}`);
  };
  const base = await serveRoutes(t, routes);
  const skip = (questionMessageId?: number) => fetch(base + API.interviewMessages(row.id), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "next", skip: true, questionMessageId }),
  });
  const next = await skip(1);
  assert.equal(next.status, 200);
  const progress = await next.json();
  assert.equal(progress.session.status, "active");
  assert.equal(progress.session.completedCount, 1);
  assert.deepEqual(progress.messages.map((message: { content: string }) => message.content), ["第一题？", "不知道", "末题？"]);
  assert.equal((await skip()).status, 409);
  assert.equal((await skip(1)).status, 409);
  assert.equal(attempts.length, 1);
  const last = await skip(messages.at(-1)?.id);
  assert.equal(last.status, 200);
  const completed = await last.json();
  assert.equal(completed.session.status, "completed");
  assert.equal(completed.session.completedCount, 2);
  assert.equal(completed.messages.at(-1).content, "本场总评");
  const report = await (await fetch(base + API.interviewReport(row.id))).json();
  assert.equal(report.averageScore, 0);
  assert.equal(report.answeredCount, 2);
  assert.deepEqual(report.attempts.map((attempt: { rawAnswer: string; evaluation: { score: number }; standardAnswer: string }) =>
    [attempt.rawAnswer, attempt.evaluation.score, attempt.standardAnswer]), paper.map((question) => ["不知道", 0, question.standardAnswer]));
});

test("旧页面的回答和查看答案不能操作新题，只有匹配题目 ID 的回答能评分", async (t) => {
  const { piAgent } = await import("../../server/context.ts");
  const originalRun = piAgent.run;
  const scored: string[] = [];
  piAgent.run = async ({ session }) => {
    scored.push(session.currentQuestion?.title ?? "");
    return { action: "answer", evaluation: { score: 85, comment: "回答准确" } };
  };
  t.after(() => { piAgent.run = originalRun; });
  DatabaseSync.statement = (sql) => {
    if (sql.startsWith("SELECT * FROM sessions")) return { get: () => ({
      id: "question-binding", status: "active", mode: "interview",
      current_question: JSON.stringify({ title: "第二题？", standardAnswer: "答案" }),
    }) };
    if (sql.includes("FROM messages")) return { all: () => [
      { id: 20, role: "assistant", kind: "question", content: "第一题？" },
      { id: 21, role: "assistant", kind: "question", content: "第二题？" },
    ] };
    if (sql.startsWith("INSERT INTO attempts")) return { run: () => ({ lastInsertRowid: 1 }) };
    if (sql.startsWith("INSERT INTO sessions") || sql.startsWith("INSERT INTO messages")) return { run: () => {} };
    throw new Error(`未预期的查询：${sql}`);
  };
  const base = await serveRoutes(t, routes);
  const post = (body: Record<string, unknown>) => fetch(base + API.interviewMessages("question-binding"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  for (const body of [
    { content: "第一题的作答", questionMessageId: 20 },
    { action: "reveal", questionMessageId: 20 },
    { content: "未指定题目的作答" },
  ]) {
    const response = await post(body);
    assert.equal(response.status, 409);
    assert.match(await response.text(), /题目/);
    assert.deepEqual(scored, []);
  }
  const response = await post({ content: "第二题的作答", questionMessageId: 21 });
  assert.equal(response.status, 200);
  assert.deepEqual(scored, ["第二题？"]);
});

test("完整模拟结束后公开每题点评和标准答案，暂停时仍隐藏", async (t) => {
  const { agent } = await import("../../server/context.ts");
  const originalSummarize = agent.summarize;
  agent.summarize = async () => "本场总评";
  t.after(() => { agent.summarize = originalSummarize; });
  const attempts = [
    { id: 1, questionTitle: "第一题？", standardAnswer: "第一题标准答案",
      evaluation: JSON.stringify({ score: 80, comment: "第一题点评" }) },
    { id: 2, questionTitle: "第二题？", standardAnswer: "第二题标准答案",
      evaluation: JSON.stringify({ score: 90, comment: "第二题点评" }) },
  ];
  const messages = attempts.flatMap((attempt) => [
    { kind: "question", content: attempt.questionTitle },
    { kind: "evaluation", content: JSON.parse(attempt.evaluation).comment },
    { kind: "answer", content: attempt.standardAnswer },
  ]);
  let status = "active";
  DatabaseSync.statement = (sql) => {
    if (sql.startsWith("SELECT * FROM sessions")) return { get: () => ({
      id: "full-test", status, started_at: new Date().toISOString(),
      settings: JSON.stringify({ full: true }), current_question: JSON.stringify({
        title: attempts[1].questionTitle, standardAnswer: attempts[1].standardAnswer,
      }),
      paper_questions: JSON.stringify([{ title: "未来题", standardAnswer: "未来答案" }]),
    }) };
    if (sql.startsWith("INSERT INTO sessions")) return { run: (...args) => { status = String(args[6]); } };
    if (sql.startsWith("INSERT INTO messages")) return { run: (_id, _role, kind, content) => {
      messages.push({ kind: String(kind), content: String(content) });
    } };
    if (sql.includes("FROM messages")) return { all: () => messages };
    if (sql.includes("FROM attempts")) return { all: () => attempts };
    throw new Error(`未预期的查询：${sql}`);
  };
  const base = await serveRoutes(t, routes);
  for (const [path, method] of [[API.interview("full-test"), "GET"], [API.interviewPause("full-test"), "POST"]]) {
    const response = await fetch(base + path, { method });
    assert.equal(response.status, 200);
    const result = await response.text();
    assert.match(result, /第二题？/);
    assert.doesNotMatch(result, /标准答案|点评|未来答案/);
    assert.equal(JSON.parse(result).session.currentQuestionState, "answered");
  }
  const report = await fetch(base + API.interviewReport("full-test"));
  assert.equal(report.status, 409);
  const ended = await fetch(base + API.interviewMessages("full-test"), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "end" }),
  });
  assert.equal(ended.status, 200);
  const result = await ended.json();
  assert.equal(result.session.status, "completed");
  assert.deepEqual(result.messages.filter((message: { kind: string }) => ["evaluation", "answer"].includes(message.kind))
    .map((message: { content: string }) => message.content), ["第一题点评", "第一题标准答案", "第二题点评", "第二题标准答案"]);
  const completedReport = await fetch(base + API.interviewReport("full-test"));
  assert.equal(completedReport.status, 200);
  const detail = await completedReport.json();
  assert.deepEqual(detail.attempts.map((attempt: { standardAnswer: string; evaluation: { comment: string } }) =>
    [attempt.standardAnswer, attempt.evaluation.comment]), [["第一题标准答案", "第一题点评"], ["第二题标准答案", "第二题点评"]]);
});

test("完整技术模拟可直接开始，忽略上次的练习范围与项目侧重", async (t) => {
  const { agent } = await import("../../server/context.ts");
  const originalChoose = agent.chooseFramework;
  agent.chooseFramework = async () => "story";
  t.after(() => { agent.chooseFramework = originalChoose; });
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "full-interview-"));
  const oldDir = config.resumeDir;
  t.after(() => { config.resumeDir = oldDir; fs.rmSync(folder, { recursive: true, force: true }); });
  config.resumeDir = folder;
  const resumePath = path.join(folder, "resume.txt");
  fs.writeFileSync(resumePath, "张三，软件开发实习经历");
  DatabaseSync.statement = (sql) => {
    if (sql.startsWith("INSERT INTO sessions") || sql.startsWith("INSERT INTO messages")) return { run: () => {} };
    if (sql.includes("FROM messages")) return { all: () => [] };
    throw new Error(`未预期的查询：${sql}`);
  };
  const base = await serveRoutes(t, routes);
  const response = await fetch(base + API.interviews, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      resumePath, mode: "jd", series: "旧选择", chapterPath: "旧选择/旧章节.md",
      resumeFocus: "project", settings: { full: true, project: "facts" },
    }),
  });
  const result = await response.json() as { session: Session };
  assert.equal(response.status, 201, JSON.stringify(result));
  assert.equal(result.session.mode, "interview");
  assert.equal(result.session.series, "完整模拟");
  assert.equal(result.session.chapterPath, "");
  assert.equal(result.session.settings?.project, "mixed");
  assert.match(result.session.currentQuestion?.title ?? "", /自我介绍/);
  assert.equal(result.session.currentQuestion?.framework, "story");
});
