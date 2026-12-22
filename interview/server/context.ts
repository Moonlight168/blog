import fs from "node:fs";
import path from "node:path";

import { InterviewAgent } from "./modules/interview/interviewer.ts";
import { config } from "./infra/config/index.ts";
import { addMessage, openDatabase, rowToSession, saveSession } from "./db/index.ts";
import { EmbeddingClient } from "./infra/external/embeddings.ts";
import { ensurePlan, focusPayload, resumeForPhase, resumeSlice, takeFocuses } from "./modules/interview/plan.ts";
import { InterviewChatAgent } from "./agent/runtime.ts";
import { DocumentEditorAgent } from "./agent/editor.ts";
import { QuestionIndex } from "./modules/question/index.ts";
import { normalizeTitle } from "./modules/question/text.ts";
import { readHistorySection } from "./modules/question/answers.ts";
import { readResume, scanJobs, scanResumes } from "./modules/document/scan.ts";
import { isAllowedJob, isAllowedResume } from "./infra/paths.ts";
import { updateEnvFile } from "./infra/config/env-file.ts";
import { readPrompt } from "./infra/prompts.ts";
import type { Db } from "./db/index.ts";
import type { Evaluation, Message, Session, SessionProgressItem, SessionWithFocus } from "../shared/types.ts";

export { isAllowedJob, isAllowedResume, readHistorySection, readResume, scanJobs, scanResumes, updateEnvFile };

/**
 * 应用上下文：进程内只建一次的单例，与它们的共享状态。
 *
 * 路由文件从这里取依赖，不各自 new —— db 连接、题库索引、模型客户端都是要共享的。
 * 启动期的副作用（题库热更新、超时巡检）不在这里，在 index.ts。
 */

export const db: Db = openDatabase(config.databasePath);
export const embeddingClient = new EmbeddingClient(config.embedding);
export const questionIndex = new QuestionIndex({ db, knowledgeRoot: config.knowledgeRoot, embeddingClient });
export const agent = new InterviewAgent({ config: config.chat, questionIndex });
export const piAgent = new InterviewChatAgent({ config: config.chat });
export const editorAgent = new DocumentEditorAgent({ config: config.chat });
/** 同一会话的消息串行处理；暂停/丢弃也要先看它。跨路由共享，故放在这里。 */
export const sessionLocks = new Set<string>();

/**
 * 正在跑的那一轮请求（按会话 id）。
 *
 * 手机切后台、锁屏时连接会断，但不该把这一轮丢掉：服务端继续跑完并落库，
 * 前端回到前台拉一次记录就能补上。只有显式「停止生成」走 cancel 接口才真的中断。
 */
export const interviewRuns = new Map<string, { turnId: string; controller: AbortController }>();

/**
 * 正在改的文档（按「类型:文件名」）。
 *
 * 和面试那一轮同理：手机切后台、锁屏、切页面都不该让改到一半的稿子停下。
 * 前端回来先查状态，等服务端改完再把盘上的内容读回来。
 */
export const documentRuns = new Map<string, AbortController>();

/** 每份文档最近一次改稿的结果（只在没在跑时读）：「改了」还是「失败了、错在哪」 */
export const documentRunResults = new Map<string, { error?: string }>();

export async function recordAnswer({ session, question, rawAnswer, evaluation }: {
  session: Session; question: { title: string; standardAnswer?: unknown }; rawAnswer: string; evaluation: Evaluation;
}) {
  const key = `${session.id}:${session.completedCount ?? 0}:${normalizeTitle(question.title)}`;
  const result = db.prepare(`INSERT INTO attempts
    (session_id,question_title,raw_answer,evaluation,created_at,attempt_key,standard_answer) VALUES(?,?,?,?,?,?,?)`)
    .run(session.id, question.title, rawAnswer, JSON.stringify(evaluation), new Date().toISOString(), key, String(question.standardAnswer ?? ""));
  return { rollback: async () => { db.prepare("DELETE FROM attempts WHERE id=?").run(result.lastInsertRowid); } };
}

let archiveTail: Promise<void> = Promise.resolve();
export async function withArchiveLock<T>(run: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const previous = archiveTail;
  archiveTail = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try { return await run(); } finally { release(); }
}

export function listAttempts(sessionId: string): Array<{ title: string; score: number; comment: string }> {
  return db.prepare("SELECT question_title AS title, evaluation FROM attempts WHERE session_id=? AND revealed=0 ORDER BY id").all(sessionId)
    .map((row) => {
      try {
        const evaluation = JSON.parse(String(row.evaluation)) as Evaluation;
        return {
          title: String(row.title),
          score: Number(evaluation?.score ?? 0),
          // 带上点评语：没有它，总评只能看着题目倒推候选人说了什么，会编
          comment: String(evaluation?.comment ?? ""),
        };
      } catch { return { title: String(row.title), score: 0, comment: "" }; }
    });
}

/** 一轮问答的结果落库。三条写入要么全成要么全不成，故走事务。 */
export function persistTurn(session: Session, userContent: string | null, messages: Message[]): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (userContent !== null) addMessage(db, session.id, { role: "user", kind: "text", content: userContent });
    saveSession(db, session);
    messages.forEach((message) => addMessage(db, session.id, message));
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** 每场面试的「题目数 / 已归档题目数 / 场均分」，列表和详情都用它，避免两处算法不一致。 */
export function attemptStats(sessionIds: Set<string>) {
  const stats = new Map<string, { questions: Set<string>; scores: number[] }>();
  if (!sessionIds.size) return stats;
  for (const row of db.prepare("SELECT session_id, question_title, evaluation, revealed, archive_status FROM attempts").all()) {
    const sessionId = String(row.session_id);
    if (!sessionIds.has(sessionId)) continue;
    // 直接查看答案的题不计分，也不该拉低场均分
    if (Number(row.revealed) === 1) continue;
    const entry = stats.get(sessionId) ?? { questions: new Set<string>(), scores: [] as number[] };
    entry.questions.add(String(row.question_title));
    try { entry.scores.push(Number((JSON.parse(String(row.evaluation)) as Evaluation)?.score ?? 0)); } catch { /* 坏数据跳过 */ }
    stats.set(sessionId, entry);
  }
  return stats;
}

/** 场均分：和 summarize 用同一套算法（四舍五入到整数）。 */
export function averageScore(scores: number[] = []): number | null {
  return scores.length ? Math.round(scores.reduce((sum, score) => sum + score, 0) / scores.length) : null;
}

export function messagesFor(sessionId: string): Message[] {
  return db.prepare("SELECT id,role,kind,content,payload,created_at AS createdAt FROM messages WHERE session_id=? ORDER BY id").all(sessionId)
    .map((row) => ({ ...row, payload: row.payload ? JSON.parse(String(row.payload)) : null })) as unknown as Message[];
}

// conversationContext 已删除：对话记录改由 pi 的 JSONL 会话持有，
// 压缩走 lane.compact（见 agent/session.ts），不再需要从 SQLite 读出来自己裁剪。

/**
 * 简历 / 自我介绍的规范正文。
 *
 * 读仓库里的 `prompts/`（通用版），**不再读私人目录** —— 私人的那几份保留在磁盘上但
 * 已退出提示词链路，免得同一份规则两处生效、互相打架。缓存由 readPrompt 负责。
 */
export function editingSpecs(): { resume: string; intro: string } {
  return {
    resume: readPrompt("editing/resume"),
    intro: readPrompt("editing/self-intro"),
  };
}

/**
 * 建会话时冻结的规则快照：面试官规则正文 + 面试宝典的关键规则行。
 *
 * 面试宝典规范留在博客仓库根（归档流程读它、与知识库一起维护），不复制进 prompts/ ——
 * 复制就会有两份真相，改一边忘一边。
 */
export function ruleSnapshot(): string {
  const rules = readPrompt("interview/rules");
  const handbookFile = path.join(config.blogRoot, "面试宝典文章格式规范.md");
  const handbook = fs.existsSync(handbookFile) ? fs.readFileSync(handbookFile, "utf8") : "";
  const keyRules = handbook.split(/\r?\n/).filter((line) => /^\d+\. \*\*|^- \[ \]/u.test(line)).join("\n");
  return `${rules}\n\n# 面试宝典关键规则快照\n${keyRules}`;
}

/**
 * 出题时要避开「已经问过的题」。只取标题、不带答案和摘要（省 token，也足够模型避让）。
 * 本场：这场答过的 + 当前这题；跨场：同简历（岗位定制时再加同 JD）最近答过的。
 */
export function askedQuestionTitles(session: Session): string[] {
  if (session.settings?.full) {
    const questions = db.prepare("SELECT content FROM messages WHERE session_id=? AND kind='question' ORDER BY id DESC LIMIT 20")
      .all(session.id).map((row) => String(row.content));
    return [...new Set([session.currentQuestion?.title ?? "", ...questions].filter(Boolean))].slice(0, 20);
  }
  const rows = db.prepare(`
    SELECT a.question_title AS title
    FROM attempts a JOIN sessions s ON s.id = a.session_id
    WHERE a.session_id = ? OR (s.resume_path = ? AND (? = '' OR s.jd_path = ?))
    ORDER BY a.id DESC LIMIT 40
  `).all(session.id, session.resumePath, session.jdPath ?? "", session.jdPath ?? "");
  const titles: string[] = [];
  if (session.currentQuestion?.title) titles.push(session.currentQuestion.title);
  for (const row of rows) {
    const title = String(row.title);
    if (title && !titles.includes(title)) titles.push(title);
  }
  return titles.slice(0, 20);
}

/** 人事面试（行为面）的题固定归到软素质文档 */
export const HR_SERIES = "基础知识";
export const HR_CHAPTER = "基础知识/协作交流.md";

function chapterNameOf(session: Session): string {
  return session.chapterPath ? path.basename(session.chapterPath, ".md") : "";
}

/**
 * 出题前的准备：算好「已经问过什么」和「本轮考哪个考点」。
 * 考点计划按「简历 + JD」（或简历 + 章节）缓存、游标跨场共享，所以每题只多一次 SQL 读。
 * 计划生成失败时留空，出题自动退回「整篇简历」的老路。
 */
/**
 * 本场各主题的进度（只列主线题，不含追问）：
 * - 有作答记录：已作答（带得分与模型点评原文）
 * - 直接查看答案：标记为视为不会
 * - 既没作答也没查看答案：跳过（未作答）
 */
export function sessionProgress(sessionId: string): SessionProgressItem[] {
  const attempts = db.prepare("SELECT question_title AS title, evaluation, revealed FROM attempts WHERE session_id=? ORDER BY id").all(sessionId)
    .map((row) => {
      const revealed = Number(row.revealed) === 1;
      let score = 0;
      let comment = "";
      try {
        const evaluation = JSON.parse(String(row.evaluation)) as Evaluation;
        score = Number(evaluation?.score ?? 0);
        comment = String(evaluation?.comment ?? "");
      } catch { /* 坏数据按空点评处理 */ }
      return { title: String(row.title), revealed, score, comment };
    });
  const questions = db.prepare("SELECT content, payload FROM messages WHERE session_id=? AND kind='question' ORDER BY id").all(sessionId)
    .map((row) => {
      let payload: { title?: string; followup?: boolean } | null = null;
      try { payload = row.payload ? JSON.parse(String(row.payload)) : null; } catch { /* 坏载荷当作无标题 */ }
      if (payload?.followup) return null;
      return String(payload?.title ?? row.content ?? "").trim();
    })
    .filter((title): title is string => Boolean(title));
  const used = new Set<number>();
  return questions.map((title) => {
    const normalized = normalizeTitle(title);
    let index = attempts.findIndex((item, position) => !used.has(position) && normalizeTitle(item.title) === normalized);
    if (index < 0) {
      index = attempts.findIndex((item, position) => {
        if (used.has(position)) return false;
        const other = normalizeTitle(item.title);
        return Boolean(other && normalized) && (other.includes(normalized) || normalized.includes(other));
      });
    }
    if (index < 0) return { title, status: "skipped" };
    used.add(index);
    const attempt = attempts[index];
    if (attempt.revealed) return { title: attempt.title, status: "viewed" };
    return { title: attempt.title, status: "answered", score: attempt.score, comment: attempt.comment };
  });
}

export async function prepareGeneration(session: Session, count = 1, allowAdaptive = true): Promise<void> {
  const target = session as SessionWithFocus;
  target.askedQuestions = askedQuestionTitles(session);
  target.progress = count === 1 ? sessionProgress(session.id) : undefined;
  target.nextFocus = undefined;
  target.nextFocuses = undefined;
  target.resumeSnippet = undefined;
  target.adaptiveContext = undefined;
  const prior = session.currentQuestion;
  const completed = session.completedCount ?? 0;
  if (allowAdaptive && count === 1 && session.mode !== "written" && session.settings?.adaptive && prior
    && Number(prior.followupDepth ?? 0) < 2 && completed > 0) {
    // 归档可能把题名换成题库标题，按原题的作答键匹配，跳过的题不会拿到上一题的回答。
    const attemptKey = `${session.id}:${completed - 1}:${normalizeTitle(prior.title)}`;
    const attempt = db.prepare("SELECT raw_answer FROM attempts WHERE attempt_key=? AND revealed=0").get(attemptKey);
    const answer = String(attempt?.raw_answer ?? "").trim();
    if (answer && !/^(?:不会|不知道|不了解|没做过|不清楚|跳过)[。！!…\s]*$/u.test(answer)) {
      const phase = prior.phase === "basics" || prior.phase === "project" || prior.phase === "view" ? prior.phase : undefined;
      target.adaptiveContext = { question: prior.title, answer: answer.slice(0, 1800), depth: Number(prior.followupDepth ?? 0) + 1, phase };
      // 追问沿用上一题的题型切片：八股切专业技能，项目切实习/项目经历，看法与未知回退完整简历
      const adaptiveSnippet = resumeForPhase(session.resumeExcerpt ?? "", phase);
      target.resumeSnippet = adaptiveSnippet || undefined;
      return;
    }
  }
  if (session.mode === "coding") {
    const row = db.prepare("SELECT COUNT(*) AS total FROM messages WHERE session_id=? AND kind='question' AND COALESCE(json_extract(payload, '$.followup'),0)=0").get(session.id);
    target.codingIndex = Number(row?.total ?? 0);
    return;
  }
  const plan = await ensurePlan({ db, agent, questionIndex, session, chapterName: chapterNameOf(session) });
  const focuses = takeFocuses(db, plan, count);
  if (!focuses.length) return;
  if (count > 1) { target.nextFocuses = focuses; return; }
  target.nextFocus = focuses[0];
  // 按题型切简历：八股只发「专业技能」，项目发「实习经历 + 项目经历」，
  // 看法 / hr 不带片段（resumeBlock 会用完整简历）。板块名对不上时退回旧的切片。
  const resume = session.resumeExcerpt ?? "";
  const phase = focuses[0].phase ?? (session.mode === "interview"
    ? (session.chapterPath.split("/")[0] === "我的项目" ? "project" : "basics")
    : undefined);
  if (phase === "basics" || phase === "project") {
    target.resumeSnippet = resumeForPhase(resume, phase) || resumeSlice(resume, focuses[0]) || undefined;
  } else {
    target.resumeSnippet = undefined;
  }
}

export { focusPayload, rowToSession };
