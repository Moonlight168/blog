import { createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-agent-core";
import type { AgentHarnessTool, ExecutionEnv } from "@earendil-works/pi-agent-core";
import { Type } from "@earendil-works/pi-ai";

/**
 * 工具装配遵循最小权限：面试只读资料，文档编辑才获得 edit/write。
 *
 * 为什么只有 submit_evaluation 是自写的：pi 没有「结构化产出」这个轮子
 * （`operationResult` 那套是 harness 内部的 operation 生命周期记录，不是给模型的工具），
 * 而「评分 + 点评」是本应用的业务契约，没有替身。
 *
 * 简历 / JD / 规则都在会话工作目录里，面试 Agent 用 pi 的 read 按需读取。
 * 「回答 vs 追问」由「有没有调 submit_evaluation」天然区分，不需要模型专门报告。
 */

/** 内置工具要从 toolContext 取 env；这个接口与 pi 内部的 ExecutionToolContext 等价，
 *  但那个名字不从包根导出，所以这里自己声明一份。 */
export interface ExecToolContext {
  env: ExecutionEnv;
}

export interface Evaluation {
  score: number;
  comment: string;
  correctedStandardAnswer?: string;
}

export interface BuildToolsOptions {
  /** 工具只回传结论，不写库 —— 存进 attempts 是服务端的事 */
  onSubmitEvaluation: (evaluation: Evaluation) => void;
}

export function buildTools({ onSubmitEvaluation }: BuildToolsOptions): AgentHarnessTool<ExecToolContext>[] {
  const submitEvaluation = {
    name: "submit_evaluation",
    label: "提交回答点评",
    description: "当候选人是在回答当前题目时调用。不会、不知道、未接触过也属于回答。不调用本工具即视为追问。",
    parameters: Type.Object({
      score: Type.Number({ minimum: 0, maximum: 100, description: "按 prompts/interviewer.md 的评分标准给 0-100" }),
      comment: Type.String({ minLength: 1, maxLength: 2_000, description: "点评要短且有用：第一句给结论（答到什么程度、最关键的问题），随后最多 2 条具体改进，每条一句话；不重复题目、不复述原话、不重抄标准答案、不写空泛鼓励" }),
      correctedStandardAnswer: Type.Optional(Type.String({
        minLength: 1, maxLength: 2_000,
        description: "仅在候选人明确纠正了题目前提时填写。提供可直接替换原答案的通用参考答案，沿用答案排版，不代候选人补造经历。",
      })),
    }),
    execute: async (
      _toolCallId: string,
      params: Evaluation,
    ) => {
      onSubmitEvaluation({
        score: Math.max(0, Math.min(100, Number(params.score))),
        comment: String(params.comment).trim(),
        ...(params.correctedStandardAnswer?.trim() ? { correctedStandardAnswer: params.correctedStandardAnswer.trim() } : {}),
      });
      return { content: [{ type: "text" as const, text: "点评已记录" }], details: {} };
    },
  } as unknown as AgentHarnessTool<ExecToolContext>;

  return [createReadTool<ExecToolContext>(), submitEvaluation];
}

/**
 * 改文档场景的工具集：只有 pi 的 read / write / edit，不开放任意命令执行。
 *
 * 没有 submit 类工具 —— 模型的产出就是**它对文件做的改动本身**，
 * 服务端改完从盘上读回来即可，不需要它再报一遍。
 */
export function buildEditingTools(): AgentHarnessTool<ExecToolContext>[] {
  return [
    createReadTool<ExecToolContext>(),
    createWriteTool<ExecToolContext>(),
    createEditTool<ExecToolContext>(),
  ];
}
