/**
 * 一场面试问多少题：按所选时长折算，每题约 5 分钟。
 *
 * 前后端共用同一份规则 —— 前端要显示「约 N 题」让人选时长时心里有数，
 * 后端要按同一个上限收尾。各写一份迟早会对不上。
 *
 * 不限时（0 分钟）按 60 分钟折算，再统一按 12 题封顶：
 * 否则考点计划会一轮轮循环下去，永远问不完。
 */
const MINUTES_PER_QUESTION = 5;
const UNLIMITED_MINUTES = 60;
const MAX_INTERVIEW_QUESTIONS = 12;
/** 极短场次也至少问两题，只问一题没有可比较的信息 */
const MIN_INTERVIEW_QUESTIONS = 2;

export function questionLimitOf(durationMinutes: number): number {
  const minutes = Number(durationMinutes) || UNLIMITED_MINUTES;
  const byTime = Math.floor(minutes / MINUTES_PER_QUESTION);
  return Math.min(MAX_INTERVIEW_QUESTIONS, Math.max(MIN_INTERVIEW_QUESTIONS, byTime));
}
