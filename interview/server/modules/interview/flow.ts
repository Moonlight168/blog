import { focusPayload } from "./plan.ts";
import { expired } from "./timer.ts";
import { normalizeAnchor } from "../archive/format.ts";
import { EVENT } from "../../../shared/events.ts";
import type { Message, Session } from "../../../shared/types.ts";

const NEXT_RE = /^(下一题|下一个|next)$/iu;
const END_RE = /^(结束|结束面试|到此为止|end)$/iu;

/**
 * 一场最多问多少题：按最长实际面试 60 分钟、每题约 5 分钟估算。
 * 不限时的场次也按这个封顶——否则考点计划会一轮轮循环下去，永远问不完。
 */
const MAX_INTERVIEW_MINUTES = 60;
const MINUTES_PER_QUESTION = 5;
const MAX_INTERVIEW_QUESTIONS = Math.floor(MAX_INTERVIEW_MINUTES / MINUTES_PER_QUESTION);

function fallbackSummary(attempts: Array<{ title: string; score: number; comment: string }>): string {
  if (!attempts.length) return "本场面试已结束。本场没有形成可评分的回答，建议下一场先完整回答 2～3 道题再查看能力趋势。";
  const average = Math.round(attempts.reduce((sum, item) => sum + Number(item.score || 0), 0) / attempts.length);
  const weakest = [...attempts].sort((a, b) => Number(a.score || 0) - Number(b.score || 0)).slice(0, 3).map((item) => item.title).join("、");
  return `**场均分：${average}/100**\n\n**当前短板**：${weakest || "暂未暴露明显短板"}\n\n**下一场重点**：优先复习低分题并重新口述一遍。`;
}

export interface TurnResult {
  session: Session;
  messages: Message[];
  /** 追问时记录用的整理后问句；回答仍保留原话 */
  userText?: string;
  /** 归档写了盘还没提交；这一轮落库成功后才 commit，失败就 rollback */
  commitArchive?: () => void;
  rollbackArchive?: () => Promise<void>;
}

/** 追问原话往往很零散，记录前整理成完整问句；失败就退回原话，不能影响答疑 */
async function followupTextForRecord(agent: any, question: string, input: string): Promise<string> {
  if (typeof agent?.normalizeFollowup !== "function") return input;
  try {
    return (await agent.normalizeFollowup({ question, input })) || input;
  } catch {
    return input;
  }
}

export async function handleInterviewMessage({ session, text, piAgent, agent, archive, listAttempts, onEvent, signal, questionCount }: any): Promise<TurnResult> {
  if (session.status !== "active") throw new Error("面试已结束");
  if (expired(session)) return advanceInterview({ session, ending: true, agent, listAttempts });
  const input = text.trim();
  if (NEXT_RE.test(input)) return advanceInterview({ session, ending: false, agent, listAttempts, questionCount });
  if (END_RE.test(input)) return advanceInterview({ session, ending: true, agent, listAttempts });
  // 本题已经直接看过答案：之后的输入只当追问答疑，不再评分
  if ((session.currentQuestion as any)?.revealed) {
    return handleInterviewFollowup({ session, text: input, piAgent, agent, onEvent, signal });
  }

  // 追问回答先攒着：等原话整理完、用户气泡更新后再吐出来，避免答案先于问题出现
  const pendingDrafts: any[] = [];
  const collectDraft = (event: any) => {
    if (event?.type === EVENT.draft) { pendingDrafts.push(event); return; }
    onEvent?.(event);
  };
  const decision = await piAgent.run({ session, text: input, onEvent: collectDraft, signal });
  signal?.throwIfAborted();
  if (decision.action === "followup") {
    const userText = await followupTextForRecord(agent, session.currentQuestion?.title ?? "", input);
    onEvent?.({ type: EVENT.user, content: userText });
    pendingDrafts.forEach((event) => onEvent?.(event));
    return { session, userText, messages: [{ role: "assistant", kind: "followup", content: decision.reply }] };
  }
  const evaluation = decision.evaluation;
  onEvent?.({ type: EVENT.evaluation, evaluation });
  onEvent?.({ type: EVENT.stage, stage: "archiving" });
  const question = session.currentQuestion;
  // 没有当前题目就无从归档 —— 说清楚，别让它到下面以「读 undefined 的 title」崩掉
  if (!question) throw new Error("这一轮没有当前题目，无法归档");
  const archived = await archive({ session, question, rawAnswer: input, evaluation });
  if (signal?.aborted) {
    await archived?.rollback?.();
    signal.throwIfAborted();
  }
  session.completedCount = (session.completedCount ?? 0) + 1;
  let summaryMessages: Message[] = [];
  if (session.mode === "written" && (session.paperIndex ?? 0) + 1 >= (session.paperQuestions?.length ?? 0)) {
    try {
      // archive 已写入本次作答；此时读取总评数据才会包含末题。
      summaryMessages = (await advanceInterview({ session, ending: true, agent, listAttempts })).messages;
      signal?.throwIfAborted();
    } catch (error) {
      await archived?.rollback?.();
      throw error;
    }
  }
  return {
    session,
    commitArchive: archived?.commit,
    rollbackArchive: archived?.rollback,
    messages: [
      { role: "assistant" as const, kind: "evaluation", content: evaluation.comment, evaluation },
      ...(archived?.notice ? [{ role: "assistant" as const, kind: "notice", content: `${archived.notice}。这次回答已记录，可在「复习」里看到；稍后可在本场「历史」详情页点「再次归档」补录进知识库。` }] : []),
      { role: "assistant", kind: "answer", content: session.currentQuestion?.standardAnswer || "（这道题暂无标准答案）" },
      ...summaryMessages,
    ] as Message[],
  };
}

/** 面试结束后只答疑：不出题、不评分、不归档 */
export async function handleInterviewFollowup({ session, text, piAgent, agent, onEvent, signal }: any): Promise<TurnResult> {
  const input = String(text ?? "").trim();
  if (!input) throw new Error("消息不能为空");
  // 结束后打字「下一题」「结束」也不能出题，直接说明，别让模型自由发挥
  if (NEXT_RE.test(input) || END_RE.test(input)) {
    return {
      session,
      messages: [{ role: "assistant" as const, kind: "followup", content: "本场面试已经结束了，不能再出题。想继续练习请新建一场面试，这里可以继续问之前题目的问题。" }],
    };
  }
  // 结束后只答疑，同样等原话整理完再显示回答
  const pendingDrafts: any[] = [];
  const collectDraft = (event: any) => {
    if (event?.type === EVENT.draft) { pendingDrafts.push(event); return; }
    onEvent?.(event);
  };
  const decision = await piAgent.run({ session, text: input, onEvent: collectDraft, signal, followupOnly: true });
  signal?.throwIfAborted();
  const reply = decision.action === "followup" && decision.reply
    ? decision.reply
    : "面试已经结束了，这里只回答问题。想继续练习可以新建一场面试。";
  const userText = await followupTextForRecord(agent, session.currentQuestion?.title ?? "", input);
  onEvent?.({ type: EVENT.user, content: userText });
  pendingDrafts.forEach((event) => onEvent?.(event));
  return { session, userText, messages: [{ role: "assistant" as const, kind: "followup", content: reply }] };
}

/**
 * 直接查看当前题的答案：只把标准答案展示出来，不评分、不归档。
 * 历史里留一条 revealed 记录，列表和详情据此显示「不计分」。
 */
export function revealAnswer({ session, db }: { session: Session; db: any }): TurnResult {
  const question = session.currentQuestion;
  if (!question) throw new Error("当前没有题目，无法查看答案");
  const title = String(question.title ?? question.prompt ?? "").trim();
  const seen = db.prepare("SELECT id FROM attempts WHERE session_id=? AND question_title=? AND revealed=1").get(session.id, title);
  if (!seen) {
    // 没作答就没有可归档的内容：不挂题库 id 与源文件，历史里只当一条「未作答」记录
    db.prepare("INSERT INTO attempts(session_id,question_title,raw_answer,evaluation,created_at,attempt_key,standard_answer,question_id,source_path,revealed) VALUES(?,?,?,?,?,?,?,?,?,1)")
      .run(
        session.id, title, "",
        JSON.stringify({ score: null, comment: "直接查看答案，本题不计入评分", revealed: true }),
        new Date().toISOString(), null, normalizeAnchor(String(question.standardAnswer ?? "")), "", "",
      );
  }
  (question as any).revealed = true;
  session.currentQuestion = question;
  return {
    session,
    messages: [{ role: "assistant" as const, kind: "answer", content: String(question.standardAnswer ?? "") || "（这道题暂无标准答案）" }],
  };
}

export async function advanceInterview({ session, ending, agent, listAttempts, questionCount }: any): Promise<TurnResult> {
  const messages: Message[] = [];
  const nextPaperIndex = (session.paperIndex ?? 0) + 1;
  const paperFinished = session.mode === "written" && nextPaperIndex >= (session.paperQuestions?.length ?? 0);
  // 问满上限就收尾：不限时场次靠它封顶，避免一直下一题
  const reachedLimit = !ending && session.mode !== "written"
    && Number(questionCount ?? 0) >= MAX_INTERVIEW_QUESTIONS;
  if (ending || paperFinished || reachedLimit) {
    session.status = "completed";
    session.endedAt = new Date().toISOString();
    const attempts = listAttempts?.(session.id) ?? [];
    let summary;
    try { summary = await agent.summarize({ session, attempts }); }
    catch { summary = fallbackSummary(attempts); }
    if (reachedLimit) {
      messages.push({
        role: "assistant",
        kind: "notice",
        content: `本场已问满 ${MAX_INTERVIEW_QUESTIONS} 题，按最长实际面试时长封顶。想继续练习可以新建一场，下面对本场做总结。`,
      });
    }
    messages.push({ role: "assistant", kind: "summary", content: summary });
    return { session, messages };
  }
  let next;
  if (session.mode === "written") {
    session.paperIndex = nextPaperIndex;
    next = session.paperQuestions[nextPaperIndex];
  } else {
    next = await agent.generateQuestion({ session });
  }
  session.currentQuestion = next;
  messages.push({ role: "assistant" as const, kind: "question", content: next.prompt ?? next.title, payload: focusPayload(session.nextFocus) });
  return { session, messages };
}
