import fs from "node:fs";
import { randomUUID } from "node:crypto";

import { HttpError, type Route } from "./router.ts";
import { asRows, normalizeResumeFocus } from "../db/index.ts";
import { API, PATTERN } from "../../shared/routes.ts";
import { config } from "../infra/config/index.ts";
import { isAllowedJob, isAllowedResume, readResume } from "../context.ts";
import { EVENT } from "../../shared/events.ts";
import { normalizeAnchor, slugify } from "../modules/archive/format.ts";
import { normalizeTitle } from "../modules/question/text.ts";
import { expired } from "../modules/interview/timer.ts";
import { discardInterviewSession } from "../modules/interview/discard.ts";
import { deleteAgentSession } from "../agent/session.ts";
import { removeWorkspace, workspacePathOf } from "../agent/workspace.ts";
import { advanceInterview, handleInterviewFollowup, handleInterviewMessage, revealAnswer } from "../modules/interview/flow.ts";
import { attemptMessageIds, followupsByAttempt } from "../modules/interview/transcript.ts";
import { listRealInterviews, readRealInterview } from "../modules/interview/real.ts";
import {
  HR_CHAPTER, HR_SERIES, agent, archive, attemptStats, averageScore,
  db, focusPayload, interviewRuns, messagesFor, persistTurn, piAgent, prepareGeneration, questionCount, questionIndex,
  rowToSession, ruleSnapshot, sessionLocks, listAttempts,
} from "../context.ts";

function requireSession(id: string) {
  const session = rowToSession(db.prepare("SELECT * FROM sessions WHERE id=?").get(id) as never);
  if (!session) throw new HttpError(404, "面试记录不存在");
  return session;
}

/** 0 = 不限时；其余收敛到 5～180 分钟，缺省 30 */
function normalizeDuration(value: unknown): number {
  const minutes = Number(value);
  if (minutes === 0) return 0;
  return Math.min(180, Math.max(5, minutes || 30));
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
      const mode = ["interview", "coding", "written", "jd", "hr"].includes(body.mode) ? body.mode : "interview";
      const jdMode = mode === "jd";
      // 人事面试不让人手选章节：行为面的题固定归到软素质文档，和岗位定制一样省掉这一步
      const hrMode = mode === "hr";
      if (hrMode && !questionIndex.topics().some((series: any) => series.chapters.some((chapter: any) => chapter.path === HR_CHAPTER))) {
        throw new HttpError(400, `人事面试需要知识库里有 ${HR_CHAPTER}，当前索引里没有`);
      }
      const jdPath = String(body.jdPath ?? "").trim();
      if (jdPath && (!isAllowedJob(jdPath, config.resumeDir) || !fs.existsSync(jdPath) || !fs.statSync(jdPath).isFile())) {
        throw new HttpError(400, "目标岗位必须是简历目录下的 Markdown / TXT / HTML 文件");
      }
      // 岗位定制不再强制选目标岗位：不选等价于「简历深挖」，只按简历出题

      // 岗位定制、「全部」章节（chapterPath 留空）都不指定具体章节，由模型按题目内容决定归档位置。
      // 但「全部」仍然锁着分类，分类必须真实存在 —— 否则会凭空造出一个新分类出来。
      if (!jdMode && !hrMode) {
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
        series: jdMode ? "岗位定制" : hrMode ? HR_SERIES : body.series,
        // 留空 = 选的是「全部」：本分类下由模型挑章节。岗位定制同样是空，只是它的分类也归模型定
        chapterPath: jdMode ? "" : hrMode ? HR_CHAPTER : String(body.chapterPath ?? "").trim(),
        mode,
        // 0 表示不限时，其余按 5～180 分钟收敛
        durationMinutes: normalizeDuration(body.durationMinutes),
        status: "active",
        startedAt: new Date().toISOString(),
        endedAt: null,
        currentQuestion: null,
        completedCount: 0,
        skillSnapshot: ruleSnapshot(),
        resumeExcerpt: readResume(body.resumePath).slice(0, 12_000),
        jdPath: jdPath || "",
        // readResume 对 .md/.txt 原样读、对 .html 转 Markdown，JD 也走同一条路
        jdExcerpt: jdPath ? readResume(jdPath).slice(0, 8_000) : "",
        // 目标岗位为空（简历深挖）时也保留方向，技能/项目只圈定简历侧范围
        resumeFocus: jdMode ? normalizeResumeFocus(body.resumeFocus) : "skill",
        paperQuestions: [],
        paperIndex: 0,
        pausedAt: null,
        pausedMs: 0,
      } as any;

      if (session.mode === "written") {
        const count = Math.min(10, Math.max(3, Math.floor(session.durationMinutes / 6)));
        await prepareGeneration(session, count);
        session.paperQuestions = await agent.generatePaper({ session, count });
        session.currentQuestion = session.paperQuestions[0];
      } else {
        await prepareGeneration(session, 1);
        session.currentQuestion = await agent.generateQuestion({ session });
      }
      persistTurn(session, null, [{
        role: "assistant",
        kind: "question",
        content: session.currentQuestion.prompt ?? session.currentQuestion.title,
        payload: focusPayload(session.nextFocus ?? session.nextFocuses?.[0]),
      }]);
      return { session, messages: messagesFor(session.id) };
    },
  },
  {
    /** 面试记录列表：模拟面试与真实面试按时间合并，靠 kind 区分 */
    method: "GET",
    pattern: API.interviews,
    handler: () => {
      const rows = db.prepare(`SELECT id,series,chapter_path AS chapterPath,resume_path AS resumePath,mode,status,
        jd_path AS jdPath,resume_focus AS resumeFocus,
        started_at AS startedAt,ended_at AS endedAt,duration_minutes AS durationMinutes,
        completed_count AS completedCount FROM sessions ORDER BY started_at DESC`).all();
      const stats = attemptStats(new Set(rows.map((row) => String(row.id))));
      const real = listRealInterviews(config.realInterviewDir);
      // 两边各自已按时间倒序，这里合并后再排一次，真实面试才能插在正确的位置
      return [
        ...rows.map((row) => {
          const stat = stats.get(String(row.id));
          return {
            ...row,
            kind: "session",
            questionCount: stat?.questions.size ?? 0,
            archivedCount: stat?.archived.size ?? 0,
            averageScore: averageScore(stat?.scores),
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
      return { session, messages: messagesFor(session.id) };
    },
  },
  {
    /** 逐题点评与归档链接（历史详情页用） */
    method: "GET",
    pattern: PATTERN.interviewReport,
    handler: ({ params }) => {
      const session = requireSession(params.id);
      const messages = messagesFor(session.id);
      const attemptRows = asRows<{ id: number; questionTitle: string; questionId: string; sourcePath: string; rawAnswer: string; evaluation: string; standardAnswer: string; createdAt: string; revealed: number }>(
        db.prepare("SELECT id,question_title AS questionTitle,question_id AS questionId,source_path AS sourcePath,raw_answer AS rawAnswer,evaluation,standard_answer AS standardAnswer,created_at AS createdAt,revealed FROM attempts WHERE session_id=? ORDER BY id").all(session.id),
      )
        .map((row) => {
          const revealed = Number(row.revealed) === 1;
          // 直接查看答案的题没作答，不算归档：不查题库，也就拿不到知识库 / 答题历史链接
          const question = revealed ? null : row.questionId
            ? db.prepare("SELECT source_path,history_url FROM questions WHERE id=?").get(row.questionId)
            : db.prepare("SELECT source_path,history_url FROM questions WHERE normalized_title=?").get(normalizeTitle(String(row.questionTitle)));
          const sourcePath = String(question?.source_path ?? row.sourcePath ?? "") || null;
          return {
            ...row,
            revealed,
            // 历史记录里也统一成最初那版锚点写法（旧记录生成时可能漏了反引号）
            standardAnswer: normalizeAnchor(String(row.standardAnswer ?? "")),
            evaluation: JSON.parse(String(row.evaluation)),
            historyUrl: question?.history_url ?? null,
            sourcePath,
            // 带锚点，否则只能落到知识库页面顶部、还得自己往下翻。
            // 锚点用 slugify 生成，与 VuePress 渲染出的 h2 id 一致（已实测比对）。
            knowledgeUrl: question && sourcePath
              ? `/series/knowledge/${sourcePath.replace(/\.md$/, ".html")}#${slugify(String(row.questionTitle))}`
              : null,
          };
        });
      // 追问不评分、不归档，但属于本场记录；挂到它发生时的题目下，历史详情里按题折叠回看
      const followups = followupsByAttempt(messages, attemptRows.length);
      const attempts = attemptRows.map((attempt, index) => ({ ...attempt, followups: followups[index] }));
      // 查看答案的题没作答：不计题数、不算归档，与列表页 attemptStats 的口径保持一致
      const answered = attempts.filter((item) => !item.revealed);
      const titles = new Set(answered.map((item) => item.questionTitle));
      const archived = new Set(answered.filter((item) => item.knowledgeUrl).map((item) => item.questionTitle));
      return {
        session,
        messages,
        attempts,
        docsBaseUrl: config.docsBaseUrl,
        questionCount: titles.size,
        archivedCount: archived.size,
        averageScore: averageScore(attempts.filter((item: any) => !item.revealed).map((item: any) => Number(item.evaluation?.score ?? 0))),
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
      sessionLocks.add(id);
      // 先建好中断句柄：校验阶段抛错时 finally 也要能引用到它
      const requestController = new AbortController();

      let streamResponse = body.stream === true;
      try {
        const session = requireSession(id);
        // 暂停中不接受任何消息（含下一题/结束）：界面上这些都禁用了，这里是兜底。
        // 放在引擎之前，否则引擎只会笼统地说「面试已结束」，还会变成 500。
        if (session.status === "paused") throw new HttpError(409, "面试已暂停，请先点「继续」");
        // 结束后不能再出题或收尾，但可以继续追问（答疑不评分、不归档）
        if (session.status !== "active" && body.action) throw new HttpError(409, "面试已结束");

        // 客户端断开（手机切后台、锁屏）不再中断这一轮：模型继续跑完并落库，
        // 前端回到前台拉一次记录就能补上点评与答案。真正的「停止生成」走 /cancel。
        interviewRuns.set(id, requestController);
        const emit = (event: unknown) => {
          if (!streamResponse || response.destroyed || response.writableEnded) return;
          if (!response.headersSent) response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", Connection: "keep-alive" });
          response.write(`${JSON.stringify(event)}\n`);
        };

        // 界面上「下一题」「结束」「查看答案」是按钮，直接指定动作，不经模型判断
        const action = ["next", "end", "reveal"].includes(body.action) ? body.action : null;
        const content = String(body.content ?? "").trim();
        if (!action && !content) throw new HttpError(400, "消息不能为空");

        // 只有「下一题」会出题；出题前把已问过的题和本轮考点挂到 session 上供提示词使用
        const wasExpired = expired(session);
        if (action === "next" && !wasExpired) await prepareGeneration(session, 1);
        // 本场已出过多少题：问满上限时 advanceInterview 会直接收尾
        const askedCount = questionCount(session.id);
        const result = wasExpired
          ? await advanceInterview({ session, ending: true, agent, listAttempts })
          : action === "reveal"
            ? revealAnswer({ session, db })
            : session.status !== "active"
              ? await handleInterviewFollowup({ session, text: content, piAgent, agent, onEvent: emit, signal: requestController.signal })
              : action
                ? await advanceInterview({ session, ending: action === "end", agent, listAttempts, questionCount: askedCount })
                : await handleInterviewMessage({
                  session, text: content, piAgent, agent, archive, listAttempts,
                  onEvent: emit, signal: requestController.signal, questionCount: askedCount,
                });

        try {
          requestController.signal.throwIfAborted();
          persistTurn(result.session, action || wasExpired ? null : (result.userText ?? content), result.messages);
          result.commitArchive?.();
        } catch (error) {
          await result.rollbackArchive?.();
          throw error;
        }

        const payload = { session: result.session, messages: messagesFor(session.id) };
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
        if (interviewRuns.get(id) === requestController) interviewRuns.delete(id);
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
    /** 停止生成：中断正在跑的这一轮模型调用，这一轮不落库、不扣分 */
    method: "POST",
    pattern: PATTERN.interviewCancel,
    handler: ({ params }) => {
      const run = interviewRuns.get(params.id);
      run?.abort(new Error("已取消本次 AI 处理"));
      return { cancelled: Boolean(run) };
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
      const workspace = workspacePathOf(session.id);
      try {
        await discardInterviewSession({
          db,
          sessionId: session.id,
          forgetAgent: () => piAgent.forget(session.id),
          deleteAgentSession: () => deleteAgentSession(session.id, workspace),
          removeWorkspace: () => removeWorkspace(session.id),
        });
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
    /**
     * 二次优化：按用户输入的提示词重写某条标准答案或追问回应。
     * 历史详情按 attemptId 定位；聊天里按 messageId 定位。只改本场记录，不动已归档题库。
     */
    method: "POST",
    pattern: PATTERN.interviewOptimize,
    handler: async ({ params, body }) => {
      const session = requireSession(params.id);
      const instruction = String(body.instruction ?? "").trim();
      if (!instruction) throw new HttpError(400, "请先写清楚想怎么优化");
      if (instruction.length > 500) throw new HttpError(400, "优化要求请控制在 500 字以内");

      const attemptId = Number(body.attemptId ?? 0);
      if (attemptId) {
        const row = db.prepare("SELECT id,question_title AS title,raw_answer AS rawAnswer,standard_answer AS standardAnswer FROM attempts WHERE id=? AND session_id=?")
          .get(attemptId, session.id) as any;
        if (!row) throw new HttpError(404, "作答记录不存在");
        const before = String(row.standardAnswer ?? "");
        const content = await agent.optimizeAnswer({
          title: String(row.title ?? ""), answer: before, rawAnswer: String(row.rawAnswer ?? ""), instruction,
        });
        db.prepare("UPDATE attempts SET standard_answer=? WHERE id=?").run(content, row.id);
        // 聊天里当时看到的那条答案跟着改，避免同一场前后两个版本
        const message = db.prepare("SELECT id FROM messages WHERE session_id=? AND kind='answer' AND content=? ORDER BY id DESC LIMIT 1")
          .get(session.id, before) as any;
        if (message) db.prepare("UPDATE messages SET content=? WHERE id=?").run(content, message.id);
        return { content };
      }

      const messageId = Number(body.messageId ?? 0);
      const message = messageId
        ? db.prepare("SELECT id,kind,content FROM messages WHERE id=? AND session_id=?").get(messageId, session.id) as any
        : null;
      if (!message) throw new HttpError(404, "要优化的内容不存在");
      if (message.kind === "followup") {
        const question = db.prepare("SELECT content FROM messages WHERE session_id=? AND id<? AND role='user' ORDER BY id DESC LIMIT 1")
          .get(session.id, message.id) as any;
        const content = await agent.optimizeFollowup({
          question: String(question?.content ?? ""), answer: String(message.content), instruction,
        });
        db.prepare("UPDATE messages SET content=? WHERE id=?").run(content, message.id);
        return { content };
      }
      if (message.kind === "answer") {
        const before = String(message.content);
        const content = await agent.optimizeAnswer({
          title: questionBeforeMessage(message.id, session.id), answer: before, instruction,
        });
        db.prepare("UPDATE messages SET content=? WHERE id=?").run(content, message.id);
        db.prepare("UPDATE attempts SET standard_answer=? WHERE session_id=? AND standard_answer=?").run(content, session.id, before);
        return { content };
      }
      throw new HttpError(400, "这条消息不支持二次优化");
    },
  },
] as Route[];

/** 这条回答消息对应哪道题：往上找最近的一条 question 消息 */
function questionBeforeMessage(messageId: number, sessionId: string): string {
  const row = db.prepare("SELECT content FROM messages WHERE session_id=? AND id<? AND kind='question' ORDER BY id DESC LIMIT 1")
    .get(sessionId, messageId) as any;
  return String(row?.content ?? "");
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
  // pausedAt 理论上不会为空，真遇到就按「本次暂停 0 毫秒」处理，不能把 now 当成起点加进去
  const pausedAtMs = session.pausedAt ? new Date(session.pausedAt).getTime() : now;
  const next = resume
    ? { ...session, status: "active", pausedAt: null, pausedMs: Number(session.pausedMs ?? 0) + Math.max(0, now - pausedAtMs) }
    : { ...session, status: "paused", pausedAt: new Date(now).toISOString() };
  persistTurn(next as any, null, []);
  return { session: next, messages: messagesFor(session.id) };
}
