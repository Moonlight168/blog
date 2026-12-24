import fs from "node:fs";
import { randomUUID } from "node:crypto";

import { HttpError, type Route } from "./router.ts";
import { asRows, normalizeResumeFocus } from "../db/index.ts";
import { API, PATTERN } from "../../shared/routes.ts";
import { interviewCommand } from "../../shared/questions.ts";
import { idlePauseAt } from "../../shared/timer.ts";
import { config } from "../infra/config/index.ts";
import { isAllowedJob, isAllowedResume, readResume } from "../context.ts";
import { EVENT } from "../../shared/events.ts";
import { normalizeAnchor } from "../modules/archive/format.ts";
import { normalizeTitle } from "../modules/question/text.ts";
import { discardInterviewSession } from "../modules/interview/discard.ts";
import { deleteAgentSession } from "../agent/session.ts";
import { removeWorkspace, workspacePathOf } from "../agent/workspace.ts";
import { advanceInterview, handleInterviewFollowup, handleInterviewMessage, revealAnswer } from "../modules/interview/flow.ts";
import { questionPayload } from "../modules/interview/plan.ts";
import { attemptMessageIds, followupsByAttempt, questionStats } from "../modules/interview/transcript.ts";
import { projectEvidence, projectEvidenceBlock } from "../modules/interview/project-facts.ts";
import { listRealInterviews, readRealInterview } from "../modules/interview/real.ts";
import {
  HR_CHAPTER, HR_SERIES, agent, recordAnswer, attemptStats, averageScore,
  db, interviewRuns, messagesFor, persistTurn, piAgent, prepareGeneration, questionIndex,
  rowToSession, ruleSnapshot, sessionLocks, listAttempts,
} from "../context.ts";

function requireSession(id: string) {
  const session = rowToSession(db.prepare("SELECT * FROM sessions WHERE id=?").get(id) as never);
  if (!session) throw new HttpError(404, "面试记录不存在");
  const pausedAt = idlePauseAt(session);
  if (pausedAt && !sessionLocks.has(id)) {
    session.status = "paused";
    session.pausedAt = pausedAt;
    persistTurn(session, null, []);
  }
  return session;
}

/** 从尾往前找当前题：先碰到 question 说明它还悬着（没作答也没看答案），先碰到点评/答案说明已消费 */
function currentQuestionState(messages: Array<{ kind: string }>) {
  let viewed = false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].kind === "evaluation") return "answered";
    if (messages[index].kind === "answer") viewed = true;
    if (messages[index].kind === "question") return viewed ? "viewed" : "unanswered";
  }
  return undefined;
}

function interviewView(session: ReturnType<typeof requireSession>) {
  const messages = messagesFor(session.id);
  const view = { ...session, currentQuestionState: currentQuestionState(messages) };
  if (!session.settings?.full || session.status === "completed") return { session: view, messages };
  const currentQuestion = view.currentQuestion && { ...view.currentQuestion, standardAnswer: "" };
  return {
    session: { ...view, currentQuestion, paperQuestions: [] },
    messages: messages.filter((message) => !["evaluation", "answer"].includes(message.kind)),
  };
}

function readSettings(body: any) {
  const settings = body.settings ?? {};
  return {
    full: settings.full === true, autoArchive: false,
    codingType: settings.codingType === "sql" ? "sql" : "algorithm",
    codingDifficulty: ["easy", "medium", "hard"].includes(settings.codingDifficulty) ? settings.codingDifficulty : "easy",
    level: ["intern", "junior", "mid", "senior"].includes(settings.level) ? settings.level : "junior",
    project: ["facts", "technical", "mixed"].includes(settings.project) ? settings.project : "mixed",
    adaptive: settings.adaptive !== false, autoNext: settings.autoNext === true,
  };
}

export default [
  {
    /**
     * 建会话：校验简历 / 岗位 / 章节，冻结规则快照与简历摘要，出第一道题。
     * 冻结是有意的 —— 会话中途改规范不该影响已在跑的这场。
     */
    method: "POST",
    pattern: API.interviews,
    status: 201,
    handler: async ({ body }) => {
      if (!isAllowedResume(body.resumePath, config.resumeDir) || !fs.existsSync(body.resumePath) || !fs.statSync(body.resumePath).isFile()) {
        throw new HttpError(400, "只能选择简历目录下的 Markdown / TXT / HTML 简历");
      }
      const settings = readSettings(body);
      const requestedMode = ["interview", "coding", "written", "jd", "hr"].includes(body.mode) ? body.mode : "interview";
      const mode = settings.full && requestedMode === "jd" ? "interview" : requestedMode;
      const jdMode = mode === "jd";
      // 人事面试不让人手选章节：行为面的题固定归到软素质文档，和岗位定制一样省掉这一步
      const hrMode = mode === "hr";
      if (hrMode && !questionIndex.topics().some((series: any) => series.chapters.some((chapter: any) => chapter.path === HR_CHAPTER))) {
        throw new HttpError(400, `人事面试需要知识库里有 ${HR_CHAPTER}，当前索引里没有`);
      }
      const requestedJob = String(body.jdPath ?? "").trim();
      const jdPath = (settings.full || jdMode) && !/(^|[\\/])简历深挖(?:\.[^./\\]+)?$/u.test(requestedJob) ? requestedJob : "";
      const resumeFocus = jdMode && !jdPath ? normalizeResumeFocus(body.resumeFocus) : "skill";
      if (resumeFocus !== "project") settings.project = "mixed";
      if (jdPath && (!isAllowedJob(jdPath, config.resumeDir) || !fs.existsSync(jdPath) || !fs.statSync(jdPath).isFile())) {
        throw new HttpError(400, "目标岗位必须是简历目录下的 Markdown / TXT / HTML 文件");
      }
      // 岗位定制不再强制选目标岗位：不选等价于「简历深挖」，只按简历出题

      // 岗位定制、「全部」章节（chapterPath 留空）都不指定具体章节，由模型按题目内容决定归档位置。
      // 但「全部」仍然锁着分类，分类必须真实存在 —— 否则会凭空造出一个新分类出来。
      if (!settings.full && !jdMode && !hrMode && mode !== "coding") {
        if (!questionIndex.topics().some((series: any) => series.name === body.series)) {
          throw new HttpError(400, "请选择有效的知识分类");
        }
        const wanted = String(body.chapterPath ?? "").trim();
        const validChapter = !wanted
          || questionIndex.topics().some((series: any) => series.name === body.series && series.chapters.some((chapter: any) => chapter.path === wanted));
        if (!validChapter) throw new HttpError(400, "请选择有效的知识分类章节");
      }

      const session = {
        id: randomUUID(),
        resumePath: body.resumePath,
        series: hrMode ? HR_SERIES : mode === "coding" ? "编码面试" : settings.full ? "完整模拟" : jdMode ? "岗位定制" : body.series,
        // 留空 = 选的是「全部」：本分类下由模型挑章节。岗位定制同样是空，只是它的分类也归模型定
        chapterPath: hrMode ? HR_CHAPTER : settings.full || jdMode || mode === "coding" ? "" : String(body.chapterPath ?? "").trim(),
        mode,
        // 兼容旧数据库字段，当前场次只累计用时
        durationMinutes: 0,
        settings,
        status: "active",
        startedAt: new Date().toISOString(),
        endedAt: null,
        currentQuestion: null,
        completedCount: 0,
        skillSnapshot: ruleSnapshot(),
        resumeExcerpt: readResume(body.resumePath),
        jdPath: jdPath || "",
        // readResume 对 .md/.txt 原样读、对 .html 转 Markdown，JD 也走同一条路
        jdExcerpt: jdPath ? readResume(jdPath) : "",
        // 目标岗位为空（简历深挖）时也保留方向，技能/项目只圈定简历侧范围
        resumeFocus,
        paperQuestions: [],
        paperIndex: 0,
        pausedAt: null,
        pausedMs: 0,
      } as any;

      if (session.mode === "written") {
        const count = session.settings.full ? 8 : 3;
        await prepareGeneration(session, count);
        session.paperQuestions = await agent.generatePaper({ session, count });
        session.currentQuestion = session.paperQuestions[0];
      } else {
        if (session.settings.full && ["interview", "jd", "hr"].includes(mode)) {
          session.currentQuestion = {
            title: "能做个简短的自我介绍吗？",
            prompt: "先简单做个自我介绍吧。",
            standardAnswer: "**锚点**：`身份 → 经历 → 匹配`\n用一句话交代身份，选一段相关经历说清自己的职责和成果，最后说明与岗位的匹配点。",
            privateTopic: true,
          };
          session.currentQuestion.framework = await agent.chooseFramework(String(session.currentQuestion.prompt));
        } else {
          await prepareGeneration(session, 1);
          session.currentQuestion = await agent.generateQuestion({ session });
        }
      }
      session.startedAt = new Date().toISOString();
      session.lastActiveAt = session.startedAt;
      persistTurn(session, null, [{
        role: "assistant",
        kind: "question",
        content: session.currentQuestion.prompt ?? session.currentQuestion.title,
        payload: questionPayload(session),
      }]);
      return interviewView(session);
    },
  },
  {
    /** 面试记录列表：模拟面试与真实面试按时间合并，靠 kind 区分 */
    method: "GET",
    pattern: API.interviews,
    handler: () => {
      const rows = db.prepare(`SELECT id,series,chapter_path AS chapterPath,resume_path AS resumePath,mode,status,
        jd_path AS jdPath,resume_focus AS resumeFocus, settings, paused_at AS pausedAt, paused_ms AS pausedMs, last_active_at AS lastActiveAt,
        started_at AS startedAt,ended_at AS endedAt,duration_minutes AS durationMinutes,
        completed_count AS completedCount FROM sessions ORDER BY started_at DESC`).all();
      const stats = attemptStats(new Set(rows.map((row) => String(row.id))));
      const kinds = new Map<string, Array<{ kind: string }>>();
      for (const row of db.prepare("SELECT session_id,kind FROM messages WHERE kind IN ('question','evaluation','answer') ORDER BY id").all()) {
        const id = String(row.session_id);
        const messages = kinds.get(id) ?? [];
        messages.push({ kind: String(row.kind) });
        kinds.set(id, messages);
      }
      const real = listRealInterviews(config.realInterviewDir);
      // 两边各自已按时间倒序，这里合并后再排一次，真实面试才能插在正确的位置
      return [
        ...rows.map((row) => {
          const stat = stats.get(String(row.id));
          return {
            ...row,
            settings: row.settings ? JSON.parse(String(row.settings)) : null,
            kind: "session",
            ...questionStats(kinds.get(String(row.id)) ?? []),
            titles: Array.from(stat?.questions ?? []),
            averageScore: row.status !== "completed" && row.settings && JSON.parse(String(row.settings)).full
              ? null : averageScore(stat?.scores),
          };
        }),
        ...real,
      ].sort((a: any, b: any) => (b.startedAt || "").localeCompare(a.startedAt || ""));
    },
  },
  {
    /** 真实面试记录（本人一手材料） */
    method: "GET",
    pattern: PATTERN.realInterview,
    handler: ({ params }) => {
      try {
        const detail = readRealInterview(config.realInterviewDir, params.id, { knowledgeRoot: config.knowledgeRoot });
        return { ...detail, docsBaseUrl: config.docsBaseUrl };
      } catch (error) {
        throw new HttpError(404, (error as Error).message);
      }
    },
  },
  {
    /** 面试进行中的轮询：会话状态 + 已有消息 */
    method: "GET",
    pattern: PATTERN.interview,
    handler: ({ params }) => {
      const session = requireSession(params.id);
      return interviewView(session);
    },
  },
  {
    /** 面试历史详情 */
    method: "GET",
    pattern: PATTERN.interviewReport,
    handler: ({ params }) => {
      const session = requireSession(params.id);
      if (session.settings?.full && session.status !== "completed") throw new HttpError(409, "面试结束后查看报告");
      const messages = messagesFor(session.id);
      const attemptRows = asRows<{ id: number; questionTitle: string; rawAnswer: string; evaluation: string; standardAnswer: string; createdAt: string; revealed: number }>(
        db.prepare("SELECT id,question_title AS questionTitle,raw_answer AS rawAnswer,evaluation,standard_answer AS standardAnswer,created_at AS createdAt,revealed FROM attempts WHERE session_id=? ORDER BY id").all(session.id),
      )
        .map((row) => {
          const revealed = Number(row.revealed) === 1;
          return {
            ...row,
            revealed,
            standardAnswer: normalizeAnchor(String(row.standardAnswer ?? "")),
            evaluation: JSON.parse(String(row.evaluation)),
          };
        });
      // 追问不评分、不归档，但属于本场记录；挂到它发生时的题目下，历史详情里按题折叠回看
      const followups = followupsByAttempt(messages, attemptRows.length);
      const attempts = attemptRows.map((attempt, index) => ({ ...attempt, followups: followups[index] }));
      // 仅看参考答案的题不计分，与历史列表口径一致。
      const answered = attempts.filter((item) => !item.revealed);

      return {
        session,
        messages,
        attempts,
        ...questionStats(messages),
        averageScore: averageScore(answered.map((item) => Number(item.evaluation?.score ?? 0))),
      };
    },
  },
  {
    /** 一轮问答。带 stream:true 时走 NDJSON，事件由 handler 自己写。 */
    method: "POST",
    pattern: PATTERN.interviewMessages,
    stream: true,
    handler: async ({ params, body, request, response }) => {
      const id = params.id;
      if (sessionLocks.has(id)) throw new HttpError(409, "当前会话正在处理上一条消息，请稍后重试");
      const session = requireSession(id);
      sessionLocks.add(id);
      // 先建好中断句柄：校验阶段抛错时 finally 也要能引用到它
      const requestController = new AbortController();
      const run = { turnId: typeof body.turnId === "string" ? body.turnId : "", controller: requestController };

      let streamResponse = body.stream === true;
      try {
        const inProgress = session.status === "active" || session.status === "paused";
        // 结束后不能再出题或收尾，但可以继续追问（答疑不评分、不归档）
        if (!inProgress && body.action) throw new HttpError(409, "面试已结束");

        // 客户端断开（手机切后台、锁屏）不再中断这一轮：模型继续跑完并落库，
        // 前端回到前台拉一次记录就能补上点评与答案。真正的「停止生成」走 /cancel。
        interviewRuns.set(id, run);
        const emit = (event: unknown) => {
          if (!streamResponse || response.destroyed || response.writableEnded) return;
          if (!response.headersSent) response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", Connection: "keep-alive" });
          response.write(`${JSON.stringify(event)}\n`);
        };

        // 界面上「下一题」「结束」「查看答案」是按钮，直接指定动作，不经模型判断
        const content = String(body.content ?? "").trim();
        const action = ["next", "end", "reveal"].includes(body.action) ? body.action
          : inProgress ? interviewCommand(content) : null;
        if (!action && !content) throw new HttpError(400, "消息不能为空");
        const messages = messagesFor(session.id);
        session.currentQuestionState = currentQuestionState(messages);
        const questionMessageId = messages.findLast((message) => message.kind === "question")?.id;
        const skipsUnanswered = action === "next" && session.currentQuestionState === "unanswered";
        const scoredSkip = skipsUnanswered && body.skip === true && session.settings?.full === true;
        const mustIdentifyQuestion = action === "reveal" || scoredSkip || (inProgress && action === null);
        if (action !== "end" && (mustIdentifyQuestion || body.questionMessageId !== undefined)
          && questionMessageId !== body.questionMessageId) {
          throw new HttpError(409, body.questionMessageId === undefined
            ? "无法确认当前题目，请刷新页面后重试"
            : "题目已更新，请核对最新题目后重试");
        }
        if (skipsUnanswered && body.skip !== true) {
          throw new HttpError(409, session.settings?.full
            ? "当前题还没有回答，请在弹窗确认按「不会」计入本场成绩"
            : "当前题还没有回答，也未查看答案；要跳过请在弹窗里确认");
        }

        // 只有「下一题」会出题；出题前把已问过的题和本轮考点挂到 session 上供提示词使用
        if (action === "reveal" && session.settings?.full && session.status !== "completed") throw new HttpError(409, "完整面试结束后查看答案");
        if (action === "reveal" && session.currentQuestionState && session.currentQuestionState !== "unanswered") {
          throw new HttpError(409, "本题已经作答或查看过答案");
        }
        if (action === "end"
          && inProgress
          && !messages.some((message) => ["answer", "followup", "evaluation"].includes(message.kind))) {
          await discardSavedSession(session.id);
          const payload = { session: { ...session, status: "completed", endedAt: new Date().toISOString(), pausedAt: null }, messages: [], discarded: true };
          emit({ type: EVENT.result, data: payload });
          if (streamResponse && !response.destroyed) response.end();
          return streamResponse ? { handled: true } : payload;
        }
        const prepareNext = (allowAdaptive: boolean) => prepareGeneration(session, 1, allowAdaptive);
        const askedQuestionCount = messages.filter((message) =>
          message.kind === "question" && !(message.payload as { followup?: unknown } | null)?.followup).length;
        const advance = () => advanceInterview({ session, ending: action === "end", agent, listAttempts, prepareNext, askedQuestionCount });
        const answerContent = scoredSkip ? "不知道" : content;
        // 动作或消息通过校验后开始计时。状态与本轮消息一同写入，失败仍保持暂停。
        const resumesOnTurn = session.status === "paused" && action !== "end";
        if (resumesOnTurn) Object.assign(session, resumeTiming(session, Date.now()));
        const result = action === "reveal"
            ? revealAnswer({ session, db })
            : session.status === "completed"
              ? await handleInterviewFollowup({ session, text: content, piAgent, onEvent: emit, signal: requestController.signal })
              : action && !scoredSkip
                ? await advance()
                : await handleInterviewMessage({
                  session, text: answerContent, piAgent, agent, recordAnswer, listAttempts,
                  onEvent: emit, signal: requestController.signal, skipToNext: scoredSkip ? advance : undefined,
                });

        try {
          requestController.signal.throwIfAborted();
          if (resumesOnTurn && result.session.status === "active") result.session.lastActiveAt = new Date().toISOString();
          persistTurn(result.session, action && !scoredSkip ? null : answerContent, result.messages);
        } catch (error) {
          await result.rollbackAnswer?.();
          throw error;
        }

        const payload = interviewView(result.session);
        emit({ type: EVENT.result, data: payload });
        if (streamResponse) {
          if (!response.destroyed) {
            if (!response.headersSent) response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
            response.end();
          }
          return { handled: true };
        }
        return payload;
      } catch (error) {
        if (streamResponse) {
          if (!response.destroyed) {
            if (!response.headersSent) response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
            response.end(`${JSON.stringify({ type: EVENT.error, error: (error as Error).message || "AI 处理失败" })}\n`);
          }
          return { handled: true };
        }
        throw error;
      } finally {
        // 只有仍是自己那双才删：并发被拒的请求不该把别人的登记抹掉
        if (interviewRuns.get(id) === run) interviewRuns.delete(id);
        sessionLocks.delete(id);
      }
    },
  },
  {
    /** 暂停 / 继续：只改会话状态与暂停计时，不调用模型 */
    method: "POST",
    pattern: PATTERN.interviewPause,
    handler: ({ params }) => setPaused(params.id, false),
  },
  {
    method: "POST",
    pattern: PATTERN.interviewResume,
    handler: ({ params }) => setPaused(params.id, true),
  },
  {
    method: "POST",
    pattern: PATTERN.interviewPresence,
    handler: ({ params }) => {
      const session = requireSession(params.id);
      if (session.status !== "active") return { status: session.status, lastActiveAt: session.lastActiveAt };
      const lastActiveAt = new Date().toISOString();
      db.prepare("UPDATE sessions SET last_active_at=? WHERE id=?").run(lastActiveAt, session.id);
      return { status: session.status, lastActiveAt };
    },
  },
  {
    /** 停止生成：中断正在跑的这一轮模型调用，这一轮不落库、不扣分 */
    method: "POST",
    pattern: PATTERN.interviewCancel,
    handler: ({ params, body }) => {
      const run = interviewRuns.get(params.id);
      if (!run?.turnId || run.turnId !== body.turnId) return { cancelled: false };
      run.controller.abort(new Error("已取消本次 AI 处理"));
      return { cancelled: true };
    },
  },
  {
    /** 结束面试时选择「不保存」：丢弃这场会话记录（题目与回答已归档，不受影响） */
    method: "POST",
    pattern: PATTERN.interviewDiscard,
    handler: async ({ params }) => {
      if (sessionLocks.has(params.id)) throw new HttpError(409, "当前会话正在处理消息，请稍后重试");
      const session = requireSession(params.id);
      sessionLocks.add(session.id);
      try {
        await discardSavedSession(session.id);
        return { discarded: true };
      } finally {
        sessionLocks.delete(session.id);
      }
    },
  },
  {
    /**
     * 删除单题记录：连同这道题的题目、我的回答、点评、标准答案与追问一起删。
     * 已归档进知识库的题目与私有答题记录不动，和「删除本场记录」的口径一致。
     */
    method: "DELETE",
    pattern: PATTERN.interviewAttemptDelete,
    handler: ({ params }) => {
      const session = requireSession(params.id);
      // 进行中的场次删单题会让后续出题的上下文对不上，结束后再删
      if (session.status === "active") throw new HttpError(409, "面试进行中，结束后才能删除单题记录");
      const attemptId = Number(params.attemptId);
      const attemptIds = asRows<{ id: number }>(db.prepare("SELECT id FROM attempts WHERE session_id=? ORDER BY id").all(session.id))
        .map((row) => Number(row.id));
      const attemptIndex = attemptIds.indexOf(attemptId);
      if (attemptIndex < 0) throw new HttpError(404, "作答记录不存在");
      // 消息按题块清掉，后面的追问才不会因为少了一条记录而错位挂到别的题上
      const messageIds = attemptMessageIds(messagesFor(session.id), attemptIds.length, attemptIndex);
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const id of messageIds) db.prepare("DELETE FROM messages WHERE id=?").run(id);
        db.prepare("DELETE FROM attempts WHERE id=?").run(attemptId);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return { deleted: true };
    },
  },
  {
    /** 先生成预览，用户确认后再改本场记录；题库与原始回答不受影响。 */
    method: "POST",
    pattern: PATTERN.interviewOptimize,
    handler: async ({ params, body }) => {
      const session = requireSession(params.id);
      const applying = body.apply === true;
      const instruction = String(body.instruction ?? "").trim();
      if (!applying && !instruction) throw new HttpError(400, "请先写清楚想怎么优化");
      if (instruction.length > 500) throw new HttpError(400, "优化要求请控制在 500 字以内");
      const proposed = String(body.content ?? "").trim();
      if (applying && (!proposed || proposed.length > 10_000)) throw new HttpError(400, "优化结果为空或过长，请重新生成");

      const attemptId = Number(body.attemptId ?? 0);
      const messageId = Number(body.messageId ?? 0);
      const target = body.target === "evaluation" ? "evaluation" : "answer";
      const messages = messagesFor(session.id);
      const attempts = asRows<{ id: number; title: string; rawAnswer: string; standardAnswer: string; evaluation: string }>(
        db.prepare("SELECT id,question_title AS title,raw_answer AS rawAnswer,standard_answer AS standardAnswer,evaluation FROM attempts WHERE session_id=? ORDER BY id").all(session.id),
      );
      const selectedMessage = messageId ? messages.find((item) => item.id === messageId) : null;
      const kind = selectedMessage?.kind ?? target;
      if (!attemptId && !selectedMessage) throw new HttpError(404, "要优化的内容不存在");
      if (!["answer", "evaluation", "followup"].includes(kind)) throw new HttpError(400, "这条消息不支持二次优化");

      const index = attemptId
        ? attempts.findIndex((item) => item.id === attemptId)
        : attempts.findIndex((_item, i) => attemptMessageIds(messages, attempts.length, i).includes(messageId));
      const attempt = attempts[index];
      if (kind !== "followup" && !attempt) throw new HttpError(404, "作答记录不存在");
      const blockIds = attempt ? attemptMessageIds(messages, attempts.length, index) : [];
      const linkedMessage = selectedMessage ?? messages.find((item) => item.id !== undefined && blockIds.includes(item.id) && item.kind === kind);
      const questionMessage = messages.find((item) => item.id !== undefined && blockIds.includes(item.id) && item.kind === "question")
        ?? (selectedMessage && messages.findLast((item) => item.kind === "question" && Number(item.id) < messageId));
      const metadata = questionMessage?.payload as { phase?: unknown; category?: unknown; projectName?: unknown } | null;
      const questionPhaseRaw = metadata?.phase;
      const questionPhase = typeof questionPhaseRaw === "string" ? questionPhaseRaw : undefined;
      const evaluation = attempt ? JSON.parse(attempt.evaluation) as { score: number; comment: string } : null;
      const current = kind === "followup" ? String(selectedMessage?.content ?? "")
        : kind === "evaluation" ? String(evaluation?.comment ?? "") : String(attempt?.standardAnswer ?? "");
      if (!current) throw new HttpError(409, "原内容为空，无法优化");

      if (!applying) {
        const projectFacts = projectEvidenceBlock(projectEvidence(session, {
          title: attempt?.title,
          prompt: questionMessage?.content,
          topic: metadata?.category,
          projectName: metadata?.projectName,
          phase: questionPhase,
        }));
        const questionIndex = questionMessage ? messages.indexOf(questionMessage) : -1;
        const nextQuestionIndex = messages.findIndex((item, i) => i > questionIndex && item.kind === "question");
        const clarifications = questionIndex >= 0
          ? messages.slice(questionIndex + 1, nextQuestionIndex < 0 ? undefined : nextQuestionIndex)
            .filter((item) => item.role === "user" && item.kind === "text" && item.content !== attempt?.rawAnswer)
            .map((item) => item.content).join("\n").slice(-2_000)
          : "";
        const projectContext = projectFacts
          ? `${projectFacts}${questionMessage ? `\n\n本题题干：\n${questionMessage.content}` : ""}${clarifications ? `\n\n候选人围绕本题的后续消息（仅核对改动范围）：\n${clarifications}` : ""}`
          : "";
        const content = kind === "followup"
          ? await agent.optimizeFollowup({
              question: String(messages.filter((item) => item.id !== undefined && item.id < messageId && item.role === "user").at(-1)?.content ?? ""),
              answer: current, instruction, projectContext,
            })
          : kind === "evaluation"
            ? await agent.optimizeEvaluation({ question: String(attempt.title), rawAnswer: String(attempt.rawAnswer), comment: current, score: Number(evaluation?.score ?? 0), instruction, projectContext })
            : await agent.optimizeAnswer({ title: String(attempt.title), rawAnswer: String(attempt.rawAnswer), answer: current, instruction, resumePath: session.resumePath, resumeExcerpt: session.resumeExcerpt, phase: questionPhase, projectContext: projectContext || undefined });
        return { content, original: current };
      }
      if (String(body.original ?? "") !== current) throw new HttpError(409, "原内容已变化，请重新生成预览");
      db.exec("BEGIN IMMEDIATE");
      try {
        if (kind === "followup") db.prepare("UPDATE messages SET content=? WHERE id=?").run(proposed, messageId);
        if (kind === "answer") {
          db.prepare("UPDATE attempts SET standard_answer=? WHERE id=?").run(proposed, attempt.id);
          if (linkedMessage?.id !== undefined) db.prepare("UPDATE messages SET content=? WHERE id=?").run(proposed, linkedMessage.id);
        }
        if (kind === "evaluation") {
          const updated = { ...evaluation, comment: proposed };
          db.prepare("UPDATE attempts SET evaluation=? WHERE id=?").run(JSON.stringify(updated), attempt.id);
          if (linkedMessage?.id !== undefined) db.prepare("UPDATE messages SET content=?,payload=? WHERE id=?").run(proposed, JSON.stringify(updated), linkedMessage.id);
        }
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
      return { content: proposed };
    },
  },
] as Route[];

/** 这条回答消息对应哪道题：往上找最近的一条 question 消息 */
function questionBeforeMessage(messageId: number, sessionId: string): string {
  const row = db.prepare("SELECT content FROM messages WHERE session_id=? AND id<? AND kind='question' ORDER BY id DESC LIMIT 1")
    .get(sessionId, messageId) as any;
  return String(row?.content ?? "");
}

function resumeTiming(session: ReturnType<typeof requireSession>, now: number) {
  const pausedAtMs = Date.parse(session.pausedAt ?? "");
  const pauseDuration = Number.isFinite(pausedAtMs) ? Math.max(0, now - pausedAtMs) : 0;
  return { status: "active", pausedAt: null, pausedMs: (session.pausedMs ?? 0) + pauseDuration, lastActiveAt: new Date(now).toISOString() };
}

function setPaused(id: string, resume: boolean) {
  // 有消息正在处理时不能改状态：那条消息结束时会把旧快照写回，暂停会被覆盖掉
  if (sessionLocks.has(id)) throw new HttpError(409, "当前会话正在处理消息，请稍后重试");
  const session = requireSession(id);
  if (resume && session.status !== "paused") throw new HttpError(400, "面试当前不在暂停中");
  if (!resume && session.status !== "active") {
    throw new HttpError(400, session.status === "paused" ? "面试已经暂停了" : "面试已结束");
  }
  const now = Date.now();
  const next = resume
    ? { ...session, ...resumeTiming(session, now) }
    : { ...session, status: "paused", pausedAt: new Date(now).toISOString() };
  persistTurn(next as any, null, []);
  return interviewView(next);
}

async function discardSavedSession(id: string) {
  const workspace = workspacePathOf(id);
  await discardInterviewSession({
    db, sessionId: id,
    forgetAgent: () => piAgent.forget(id),
    deleteAgentSession: () => deleteAgentSession(id, workspace),
    removeWorkspace: () => removeWorkspace(id),
  });
}
