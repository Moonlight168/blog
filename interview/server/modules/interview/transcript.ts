import type { Message } from "../../../shared/types.ts";

/** 一轮追问：候选人的问题 + 面试官的回应，都不计分、不进答题历史。 */
export interface FollowupExchange {
  /** 回应那条消息的 id：二次优化时按它定位 */
  id?: number;
  question: string;
  answer: string;
  createdAt?: string;
}

/**
 * 把追问挂到对应的题目上，返回与 attempts 同序的分组。
 *
 * 追问落库时固定是相邻的「user text → assistant followup」两条；
 * 每道题的作答轮次会写入 question → … → answer，
 * 所以「第几个 answer 消息」就对应「第几条 attempt」，两边都按 id 排序。
 */
export function followupsByAttempt(messages: Message[], attemptCount: number): FollowupExchange[][] {
  const byQuestion: FollowupExchange[][] = [];
  let questionIndex = -1;
  let pendingQuestion: Message | null = null;

  for (const message of messages) {
    if (message.role === "assistant" && message.kind === "question") {
      questionIndex += 1;
      byQuestion[questionIndex] ??= [];
      pendingQuestion = null;
      continue;
    }
    if (message.role === "user" && message.kind === "text") {
      pendingQuestion = message;
      continue;
    }
    if (message.role !== "assistant" || message.kind !== "followup" || !pendingQuestion) continue;
    if (questionIndex < 0) continue;
    byQuestion[questionIndex].push({
      id: message.id,
      question: pendingQuestion.content,
      answer: message.content,
      createdAt: message.createdAt,
    });
    pendingQuestion = null;
  }

  const groups = Array.from({ length: attemptCount }, () => [] as FollowupExchange[]);
  let answerCount = 0;
  questionIndex = -1;
  for (const message of messages) {
    if (message.role === "assistant" && message.kind === "question") {
      questionIndex += 1;
      continue;
    }
    if (message.role !== "assistant" || message.kind !== "answer") continue;
    if (questionIndex >= 0 && answerCount < attemptCount) groups[answerCount] = byQuestion[questionIndex] ?? [];
    answerCount += 1;
  }
  return groups;
}

/**
 * 一条作答记录对应的整段对话消息 id：题目、我的回答、点评 / 提示、标准答案，
 * 以及挂在这道题下的追问。
 *
 * 落库顺序固定是「question → … → answer」；跳过的题没有 answer 消息、也不产生 attempt，
 * 所以 attempts 与「带标准答案的题块」同序。数量对不上说明历史已经错位，
 * 这时返回空数组 —— 宁可只删记录，也不猜着删掉别的题的消息。
 */
export function attemptMessageIds(messages: Message[], attemptCount: number, attemptIndex: number): number[] {
  const blocks: Array<{ ids: number[]; answered: boolean }> = [];
  let current: { ids: number[]; answered: boolean } | null = null;
  for (const message of messages) {
    if (message.role === "assistant" && message.kind === "question") {
      current = { ids: [], answered: false };
      blocks.push(current);
    }
    if (!current) continue;
    if (message.id !== undefined) current.ids.push(message.id);
    if (message.role === "assistant" && message.kind === "answer") current.answered = true;
  }
  const answered = blocks.filter((block) => block.answered);
  if (answered.length !== attemptCount) return [];
  return answered[attemptIndex]?.ids ?? [];
}

export function questionStats(messages: Array<{ kind: string }>) {
  const questions: Array<"pending" | "viewed" | "answered"> = [];
  for (const { kind } of messages) {
    const index = questions.length - 1;
    if (kind === "question") questions.push("pending");
    else if (index >= 0 && kind === "evaluation") questions[index] = "answered";
    else if (index >= 0 && kind === "answer" && questions[index] === "pending") questions[index] = "viewed";
  }
  return {
    questionCount: questions.length,
    answeredCount: questions.filter(state => state === "answered").length,
    viewedCount: questions.filter(state => state === "viewed").length,
    unansweredCount: questions.filter(state => state === "pending").length,
  };
}
