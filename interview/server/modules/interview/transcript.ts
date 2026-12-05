import type { Message } from "../../../shared/types.ts";

/** 一轮追问：候选人的问题 + 面试官的回应，都不计分、不进答题历史。 */
export interface FollowupExchange {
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
