import { serveRoutes } from "../helpers/api-fixture.ts";
import { DatabaseSync } from "../helpers/memory-database.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { API } from "../../shared/routes.ts";
import type { Session } from "../../shared/types.ts";

const { default: routes } = await import("../../server/api/interviews.ts");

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

test("未入库作答只保留目标章节，不生成虚假的知识库链接", async (t) => {
  DatabaseSync.statement = (sql) => {
    if (sql.startsWith("SELECT * FROM sessions")) return { get: () => ({ id: "report-test", status: "completed" }) };
    if (sql.includes("FROM attempts")) return { all: () => [{
      id: 1, questionTitle: "什么是状态机？", questionId: "", sourcePath: "Java/状态机.md",
      rawAnswer: "我的回答", evaluation: JSON.stringify({ score: 60, comment: "继续练习" }),
      standardAnswer: "**锚点**：`状态定边界`",
    }] };
    if (sql.includes("FROM questions")) return { get: () => undefined };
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
  assert.equal(report.attempts[0].knowledgeUrl, null);
  assert.equal(report.attempts[0].standardAnswer, "**锚点**：`状态定边界`", "历史详情要能拿到标准答案");
  assert.equal(report.archivedCount, 0);
});

test("直接查看答案的题不归档：不查题库、不计题数、不计入已归档", async (t) => {
  DatabaseSync.statement = (sql) => {
    if (sql.startsWith("SELECT * FROM sessions")) return { get: () => ({ id: "reveal-test", status: "completed" }) };
    if (sql.includes("FROM attempts")) return { all: () => [{
      id: 1, questionTitle: "什么是状态机？", questionId: "", sourcePath: "",
      rawAnswer: "", evaluation: JSON.stringify({ score: null, comment: "直接查看答案，本题不计入评分", revealed: true }),
      standardAnswer: "**锚点**：`状态定边界`", createdAt: "2026-01-01T00:00:03.000Z", revealed: 1,
    }] };
    // 查看答案的题不应再拿题库信息，走到这里说明还在按已归档处理
    if (sql.includes("FROM questions")) throw new Error("查看答案的题不该查题库");
    if (sql.includes("FROM messages")) return { all: () => [] };
    throw new Error(`未预期的查询：${sql}`);
  };
  const base = await serveRoutes(t, routes);
  const response = await fetch(base + API.interviewReport("reveal-test"));
  assert.equal(response.status, 200);
  const report = await response.json() as {
    attempts: Array<{ knowledgeUrl: string | null; historyUrl: string | null; revealed: boolean }>;
    questionCount: number; archivedCount: number; averageScore: number | null;
  };
  assert.equal(report.attempts[0].revealed, true);
  assert.equal(report.attempts[0].knowledgeUrl, null);
  assert.equal(report.attempts[0].historyUrl, null);
  assert.equal(report.questionCount, 0);
  assert.equal(report.archivedCount, 0);
  assert.equal(report.averageScore, null);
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
