/**
 * 一次性回填：把历史模拟面试的「总评 / 点评 / 标准答案 / 追问回答」按新提示词重写。
 *
 * 只处理 SQLite 里的模拟面试记录；真实面试是文件读取的，不在这里，天然不会被改。
 * 写入前先备份数据库；单条失败只跳过这一条，不影响其他记录。
 */
import fs from "node:fs";
import path from "node:path";

import { config } from "../server/infra/config/index.ts";
import { agent, db, rowToSession } from "../server/context.ts";
import { asRow, asRows } from "../server/db/index.ts";
import type { Session, SessionRow } from "../shared/types.ts";

interface AttemptRecord {
  id: number;
  question_title: string;
  raw_answer: string;
  evaluation: string;
  standard_answer: string;
}

interface HistoryMessage {
  id: number;
  role: string;
  kind: string;
  content: string;
  payload: string | null;
}

function log(message: string): void {
  process.stdout.write(`${message}\n`);
}

function backupDatabase(): string {
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
  const target = path.join(config.dataDir, `interview.sqlite.bak-${stamp}`);
  fs.copyFileSync(config.databasePath, target);
  return target;
}

function loadSession(id: string): Session | null {
  return rowToSession(asRow<SessionRow>(db.prepare("SELECT * FROM sessions WHERE id=?").get(id)));
}

function targetSessionIds(): string[] {
  const explicit = process.argv
    .filter((arg) => arg.startsWith("--session="))
    .map((arg) => arg.slice("--session=".length))
    .filter(Boolean);
  if (explicit.length) return explicit;
  const includeActive = process.argv.includes("--include-active");
  const statuses = includeActive ? ["completed", "active"] : ["completed"];
  const placeholders = statuses.map(() => "?").join(",");
  return asRows<{ id: string }>(db.prepare(
    `SELECT id FROM sessions WHERE status IN (${placeholders}) ORDER BY started_at`,
  ).all(...statuses)).map((row) => String(row.id));
}

function loadAttempts(sessionId: string): AttemptRecord[] {
  return asRows<AttemptRecord>(db.prepare(
    "SELECT id,question_title,raw_answer,evaluation,standard_answer FROM attempts WHERE session_id=? ORDER BY id",
  ).all(sessionId));
}

function loadMessages(sessionId: string): HistoryMessage[] {
  return asRows<HistoryMessage>(db.prepare(
    "SELECT id,role,kind,content,payload FROM messages WHERE session_id=? ORDER BY id",
  ).all(sessionId));
}

function evaluationOf(attempt: AttemptRecord): { score: number; comment: string } {
  try {
    const parsed = JSON.parse(attempt.evaluation || "{}") as { score?: number; comment?: string };
    return { score: Number(parsed.score ?? 0), comment: String(parsed.comment ?? "") };
  } catch {
    return { score: 0, comment: "" };
  }
}

async function rewriteAttempt(session: Session, attempt: AttemptRecord, index: number, messages: HistoryMessage[]): Promise<{ score: number; comment: string }> {
  const evaluation = evaluationOf(attempt);
  if (!evaluation.comment) return evaluation;
  const questionMessages = messages.filter((item) => item.kind === "question");
  const prompt = questionMessages[index]?.content || attempt.question_title;
  const comment = await agent.rewriteComment({
    question: attempt.question_title,
    rawAnswer: attempt.raw_answer,
    standardAnswer: attempt.standard_answer,
    comment: evaluation.comment,
  });
  const standardAnswer = attempt.standard_answer
    ? await agent.rewriteStandardAnswer({ session, title: attempt.question_title, prompt, standardAnswer: attempt.standard_answer })
    : attempt.standard_answer;
  db.prepare("UPDATE attempts SET evaluation=?, standard_answer=? WHERE id=?")
    .run(JSON.stringify({ ...evaluation, comment }), standardAnswer, attempt.id);
  const evaluationMessage = messages.filter((item) => item.kind === "evaluation")[index];
  if (evaluationMessage) {
    db.prepare("UPDATE messages SET content=?, payload=? WHERE id=?")
      .run(comment, JSON.stringify({ ...evaluation, comment }), evaluationMessage.id);
  }
  const answerMessage = messages.filter((item) => item.kind === "answer")[index];
  if (answerMessage && standardAnswer) {
    db.prepare("UPDATE messages SET content=? WHERE id=?").run(standardAnswer, answerMessage.id);
  }
  return { score: evaluation.score, comment };
}

interface FollowupPair {
  userMessage: HistoryMessage;
  followupMessage: HistoryMessage;
  question: string;
}

/** 追问固定是相邻的「user text → assistant followup」，按题目顺序归属 */
function followupPairs(messages: HistoryMessage[], attempts: AttemptRecord[]): FollowupPair[] {
  const pairs: FollowupPair[] = [];
  let questionCursor = -1;
  let currentTitle = "";
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.kind === "question") {
      questionCursor += 1;
      currentTitle = attempts[questionCursor]?.question_title ?? "";
    }
    if (message.kind !== "followup") continue;
    const previous = messages[index - 1];
    if (!previous || previous.role !== "user" || previous.kind !== "text") continue;
    pairs.push({ userMessage: previous, followupMessage: message, question: currentTitle });
  }
  return pairs;
}

async function normalizeFollowupQuestions(messages: HistoryMessage[], attempts: AttemptRecord[]): Promise<number> {
  let changed = 0;
  for (const pair of followupPairs(messages, attempts)) {
    try {
      const question = await agent.normalizeFollowup({
        question: pair.question || pair.followupMessage.content,
        input: pair.userMessage.content,
      });
      if (question && question !== pair.userMessage.content) {
        db.prepare("UPDATE messages SET content=? WHERE id=?").run(question, pair.userMessage.id);
        changed += 1;
      }
    } catch (error) {
      console.warn(`追问整理失败，保留原话：${(error as Error).message}`);
    }
  }
  return changed;
}

async function rewriteFollowups(messages: HistoryMessage[], attempts: AttemptRecord[]): Promise<void> {
  for (const pair of followupPairs(messages, attempts)) {
    try {
      const followupQuestion = await agent.normalizeFollowup({
        question: pair.question || pair.followupMessage.content,
        input: pair.userMessage.content,
      });
      if (followupQuestion && followupQuestion !== pair.userMessage.content) {
        db.prepare("UPDATE messages SET content=? WHERE id=?").run(followupQuestion, pair.userMessage.id);
      }
      const reply = await agent.rewriteFollowup({
        question: pair.question || pair.followupMessage.content,
        followupQuestion,
        answer: pair.followupMessage.content,
      });
      db.prepare("UPDATE messages SET content=? WHERE id=?").run(reply, pair.followupMessage.id);
    } catch (error) {
      console.warn(`追问回填失败，保留原文：${(error as Error).message}`);
    }
  }
}

async function rewriteSummary(session: Session, messages: HistoryMessage[], attempts: Array<{ score: number; comment: string }>): Promise<void> {
  const summaryMessage = messages.find((item) => item.kind === "summary");
  if (!summaryMessage) return;
  const scored = loadAttempts(session.id).map((attempt, index) => ({
    title: attempt.question_title,
    score: attempts[index]?.score ?? 0,
    comment: attempts[index]?.comment ?? "",
  }));
  const summary = await agent.summarize({ session, attempts: scored });
  db.prepare("UPDATE messages SET content=? WHERE id=?").run(summary, summaryMessage.id);
}

function widthUnits(text: string): number {
  let total = 0;
  for (const char of text) {
    if (/[\u4e00-\u9fa5]/u.test(char)) total += 1;
    else if (char.trim()) total += 0.5;
  }
  return total;
}

/** 只挑主句过长、或用分号把多个概念挤在一条明细里的答案重写，避免反复压缩已经清楚的答案 */
function needsReadabilityRewrite(answer: string): boolean {
  for (const line of answer.split("\n")) {
    const main = /^\d+\.\s+\*\*[^*]+\*\*：(.*)$/u.exec(line);
    if (main && widthUnits(main[1]) > 20) return true;
    if (/^\s{3,}-\s/u.test(line) && /[；;]/u.test(line)) return true;
  }
  return false;
}

async function rewriteAnswerOnly(session: Session, attempt: AttemptRecord, index: number, messages: HistoryMessage[]): Promise<void> {
  if (!attempt.standard_answer || !needsReadabilityRewrite(attempt.standard_answer)) return;
  const prompt = messages.filter((item) => item.kind === "question")[index]?.content || attempt.question_title;
  const standardAnswer = await agent.rewriteStandardAnswer({
    session, title: attempt.question_title, prompt, standardAnswer: attempt.standard_answer,
  });
  db.prepare("UPDATE attempts SET standard_answer=? WHERE id=?").run(standardAnswer, attempt.id);
  const answerMessage = messages.filter((item) => item.kind === "answer")[index];
  if (answerMessage) {
    db.prepare("UPDATE messages SET content=? WHERE id=?").run(standardAnswer, answerMessage.id);
  }
}

async function backfillSession(id: string): Promise<void> {
  const session = loadSession(id);
  if (!session) return;
  const attempts = loadAttempts(id);
  const messages = loadMessages(id);
  if (process.argv.includes("--followups-only")) {
    const changed = await normalizeFollowupQuestions(messages, attempts);
    log(`已整理追问：${session.id}（${changed} 条）`);
    return;
  }
  if (process.argv.includes("--answers-only")) {
    for (let index = 0; index < attempts.length; index += 1) {
      try {
        await rewriteAnswerOnly(session, attempts[index], index, messages);
      } catch (error) {
        console.warn(`标准答案回填失败（${attempts[index].question_title}）：${(error as Error).message}`);
      }
    }
    log(`已回填标准答案：${session.id}（${attempts.length} 题）`);
    return;
  }
  const rewritten: Array<{ score: number; comment: string }> = [];
  for (let index = 0; index < attempts.length; index += 1) {
    try {
      rewritten.push(await rewriteAttempt(session, attempts[index], index, messages));
    } catch (error) {
      rewritten.push(evaluationOf(attempts[index]));
      console.warn(`点评/标准答案回填失败（${attempts[index].question_title}）：${(error as Error).message}`);
    }
  }
  await rewriteFollowups(messages, attempts);
  try {
    await rewriteSummary(session, messages, rewritten);
  } catch (error) {
    console.warn(`总评回填失败：${(error as Error).message}`);
  }
  log(`已回填：${session.id}（${attempts.length} 题）`);
}

async function main(): Promise<void> {
  const backup = backupDatabase();
  log(`数据库已备份：${backup}`);
  const ids = targetSessionIds();
  log(`待回填的模拟面试：${ids.length} 场`);
  for (const id of ids) {
    try {
      await backfillSession(id);
    } catch (error) {
      console.warn(`跳过 ${id}：${(error as Error).message}`);
    }
  }
  log("回填结束");
}

await main();
