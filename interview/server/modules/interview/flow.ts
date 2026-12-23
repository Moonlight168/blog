import { questionPayload } from "./plan.ts";
import { normalizeAnchor } from "../archive/format.ts";
import { EVENT } from "../../../shared/events.ts";
import { interviewCommand } from "../../../shared/questions.ts";
import type { Message, Session } from "../../../shared/types.ts";

function fallbackSummary(attempts: Array<{ title: string; score: number; comment: string }>): string {
  if (!attempts.length) {
    return "**本场场均分**：本场没有点评记录\n**整体评价**：暂无评估——本场没有形成可评分的回答\n**薄弱**：暂未暴露明显短板\n**下一场重点**：先完整回答 2～3 道题再查看能力趋势";
  }
  const average = Math.round(attempts.reduce((sum, item) => sum + Number(item.score || 0), 0) / attempts.length);
  const weakest = [...attempts].sort((a, b) => Number(a.score || 0) - Number(b.score || 0)).slice(0, 3).map((item) => item.title).join("、");
  return `**本场场均分**：${average}/100（${attempts.length} 题）\n**整体评价**：暂无评估——优先复习低分题\n**薄弱**：${weakest || "暂未暴露明显短板"}\n**下一场重点**：重新口述低分题并补齐关键点`;
}

export interface TurnResult {
  session: Session;
  messages: Message[];
  /** 落盘失败时撤回本轮作答 */
  rollbackAnswer?: () => Promise<void>;
}

export async function handleInterviewMessage({ session, text, piAgent, agent, recordAnswer, listAttempts, onEvent, signal, skipToNext }: any): Promise<TurnResult> {
  if (session.status !== "active") throw new Error("面试已结束");
  const input = text.trim();
  if (session.currentQuestionState === "answered" || session.currentQuestionState === "viewed" || session.currentQuestion?.revealed) {
    return handleInterviewFollowup({ session, text: input, piAgent, onEvent, signal });
  }

  // 等模型确认这是答疑再显示正文，评分轮次只显示结构化点评。
  const pendingDrafts: any[] = [];
  const collectDraft = (event: any) => {
    if (event?.type === EVENT.draft) { pendingDrafts.push(event); return; }
    onEvent?.(event);
  };
  // 明确选择「不会」时直接记分。
  const decision = skipToNext
    ? { action: "answer", evaluation: { score: 0, comment: "本题选择了「不会」，计 0 分。" } }
    : await piAgent.run({ session, text: input, onEvent: collectDraft, signal });
  signal?.throwIfAborted();
  if (decision.action === "followup") {
    pendingDrafts.forEach((event) => onEvent?.(event));
    return { session, messages: [{ role: "assistant", kind: "followup", content: decision.reply }] };
  }
  const { correctedStandardAnswer, ...evaluation } = decision.evaluation;
  if (!session.settings?.full) onEvent?.({ type: EVENT.evaluation, evaluation });
  const question = session.currentQuestion;
  // 没有当前题目就无从归档 —— 说清楚，别让它到下面以「读 undefined 的 title」崩掉
  if (!question) throw new Error("这一轮没有当前题目，无法记录作答");
  const answeredQuestion = correctedStandardAnswer
    ? { ...question, standardAnswer: normalizeAnchor(correctedStandardAnswer) }
    : question;
  const saved = await recordAnswer({ session, question: answeredQuestion, rawAnswer: input, evaluation });
  if (signal?.aborted) {
    await saved?.rollback?.();
    signal.throwIfAborted();
  }
  session.currentQuestion = answeredQuestion;
  session.currentQuestionState = "answered";
  session.completedCount = (session.completedCount ?? 0) + 1;
  let nextMessages: Message[] = [];
  const lastPaperQuestion = session.mode === "written" && (session.paperIndex ?? 0) + 1 >= (session.paperQuestions?.length ?? 0);
  if (skipToNext || lastPaperQuestion) {
    try {
      // 先写入本次作答，切题或收尾时才能读到本题得分。
      const next = skipToNext ? await skipToNext() : await advanceInterview({ session, ending: true, agent, listAttempts });
      nextMessages = next.messages;
      signal?.throwIfAborted();
    } catch (error) {
      await saved?.rollback?.();
      throw error;
    }
  }
  return {
    session,
    rollbackAnswer: saved?.rollback,
    messages: [
      { role: "assistant" as const, kind: "evaluation", content: evaluation.comment, evaluation },
      { role: "assistant", kind: "answer", content: answeredQuestion.standardAnswer || "（这道题暂无标准答案）" },
      ...nextMessages,
    ] as Message[],
  };
}

/** 当前题已处理或面试结束后的答疑。 */
export async function handleInterviewFollowup({ session, text, piAgent, onEvent, signal }: any): Promise<TurnResult> {
  const input = String(text ?? "").trim();
  if (!input) throw new Error("消息不能为空");
  // 结束后打字「下一题」「结束」也不能出题，直接说明，别让模型自由发挥
  if (session.status === "completed" && interviewCommand(input)) {
    return {
      session,
      messages: [{ role: "assistant" as const, kind: "followup", content: "本场面试已经结束了，不能再出题。想继续练习请新建一场面试，这里可以继续问之前题目的问题。" }],
    };
  }
  const decision = await piAgent.run({ session, text: input, onEvent, signal, followupOnly: true });
  signal?.throwIfAborted();
  const reply = decision.action === "followup" && decision.reply
    ? decision.reply
    : session.status === "completed" ? "面试已经结束。可以继续就本场题目提问。"
      : "这道题已经处理过了。可以继续提问，或进入下一题。";
  return { session, messages: [{ role: "assistant" as const, kind: "followup", content: reply }] };
}

/**
 * 直接查看当前题的答案：只把标准答案展示出来，不评分、不归档。
 * 历史里留一条 revealed 记录，列表和详情据此显示「不计分」。
 */
export function revealAnswer({ session, db }: { session: Session; db: any }): TurnResult {
  const question = session.currentQuestion;
  if (!question) throw new Error("当前没有题目，无法查看答案");
  if (session.currentQuestionState === "answered" || session.currentQuestionState === "viewed" || question.revealed) {
    throw new Error("本题已经作答或查看过答案");
  }
  const title = String(question.title ?? question.prompt ?? "").trim();
  const inserted = db.prepare("INSERT INTO attempts(session_id,question_title,raw_answer,evaluation,created_at,attempt_key,standard_answer,question_id,source_path,revealed) VALUES(?,?,?,?,?,?,?,?,?,1)")
      .run(
        session.id, title, "",
        JSON.stringify({ score: null, comment: "直接查看答案，本题不计入评分", revealed: true }),
        new Date().toISOString(), null, normalizeAnchor(String(question.standardAnswer ?? "")), "", "",
      );
  session.currentQuestion = { ...question, revealed: true };
  session.currentQuestionState = "viewed";
  return {
    session,
    rollbackAnswer: async () => { db.prepare("DELETE FROM attempts WHERE id=?").run(inserted.lastInsertRowid); },
    messages: [{ role: "assistant" as const, kind: "answer", content: String(question.standardAnswer ?? "") || "（这道题暂无标准答案）" }],
  };
}

/** 结束本场并生成总评：手动结束、书面末题、模型判断问得差不多都走这里 */
async function finishSession({ session, agent, listAttempts }: any): Promise<Message[]> {
  // 暂停中直接结束：把当前这段暂停也计入已暂停时长，避免总用时把暂停时间算进去
  if (session.pausedAt) {
    const pausedAtMs = Date.parse(session.pausedAt);
    if (Number.isFinite(pausedAtMs)) {
      session.pausedMs = Number(session.pausedMs ?? 0) + Math.max(0, Date.now() - pausedAtMs);
    }
    session.pausedAt = null;
  }
  session.status = "completed";
  session.endedAt = new Date().toISOString();
  const attempts = listAttempts?.(session.id) ?? [];
  let summary;
  try { summary = await agent.summarize({ session, attempts }); }
  catch { summary = fallbackSummary(attempts); }
  return [{ role: "assistant" as const, kind: "summary", content: summary }];
}

export async function advanceInterview({ session, ending, agent, listAttempts, prepareNext, askedQuestionCount = 0 }: any): Promise<TurnResult> {
  const messages: Message[] = [];
  const nextPaperIndex = (session.paperIndex ?? 0) + 1;
  const paperFinished = session.mode === "written" && nextPaperIndex >= (session.paperQuestions?.length ?? 0);
  if (ending || paperFinished) {
    messages.push(...(await finishSession({ session, agent, listAttempts })));
    return { session, messages };
  }
  // 完整模拟 / 专项练习：已经问过至少 2 道主题（已作答、查看答案或跳过都算）后，
  // 把「问得差不多就收尾」交给出题模型在本次调用里一起判断；编码面试保持手动结束。
  const allowEnd = !["written", "coding"].includes(session.mode) && askedQuestionCount >= 2;
  let next;
  if (session.mode === "written") {
    session.paperIndex = nextPaperIndex;
    next = session.paperQuestions[nextPaperIndex];
  } else {
    await prepareNext?.(true);
    next = await agent.generateQuestion({ session, allowEnd });
    if (next === null && prepareNext) {
      // 模型判断上一条回答没有可追问的点，再读取并推进常规考点。
      await prepareNext(false);
      next = await agent.generateQuestion({ session, allowEnd });
    }
    if (next?.ended === true) {
      messages.push(...(await finishSession({ session, agent, listAttempts })));
      return { session, messages };
    }
    if (!next) throw new Error("模型没有生成下一题");
  }
  session.currentQuestion = next;
  session.currentQuestionState = "unanswered";
  messages.push({ role: "assistant" as const, kind: "question", content: next.prompt ?? next.title, payload: questionPayload(session) });
  return { session, messages };
}
