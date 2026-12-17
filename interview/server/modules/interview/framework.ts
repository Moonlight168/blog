/** 仅校验模型给出的框架类型；这里不根据题干做任何推断。 */
export type AnswerFramework = "conclusion" | "process" | "tradeoff" | "story";

export function answerFramework(value: unknown): AnswerFramework | null {
  return value === "conclusion" || value === "process" || value === "tradeoff" || value === "story" ? value : null;
}
