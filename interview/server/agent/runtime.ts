import { renderPrompt } from "../infra/prompts.ts";
import { AgentHarness, type AgentLane } from "@earendil-works/pi-agent-core";
import fs from "node:fs";
import path from "node:path";

import { assertConfigured, makeModels } from "./model.ts";
import { withAbortSignal } from "@earendil-works/pi-agent-core/harness/context";

import { AGENT_CONTEXT, assertRunSucceeded, compactIfNeeded, createEnv, createSessionRepo, createToolEnv, openOrCreateSession, readTurnReply } from "./session.ts";
import { buildTools, type Evaluation } from "./tools.ts";
import { prepareWorkspace } from "./workspace.ts";
import { projectEvidence, projectEvidenceBlock } from "../modules/interview/project-facts.ts";
import type { ServiceConfig } from "../infra/config/index.ts";
import type { Session } from "../../shared/types.ts";
import { EVENT } from "../../shared/events.ts";

/**
 * 面试一轮的 agent 运行时。
 *
 * 工具只给 pi 的 read，再加一个领域工具 submit_evaluation；面试过程不需要写文件或执行命令。
 * 对话记录存在 pi 的 JSONL 会话里，上下文压缩交给 pi 的 compaction。
 *
 * 「回答 vs 追问」不靠模型专门报告：调了 submit_evaluation 就是回答，没调就是追问。
 */

export interface TurnEvent { type: string; [key: string]: unknown }

export interface RunInput {
  session: Session & { currentQuestion?: { title?: string; standardAnswer?: string } | null };
  text: string;
  signal?: AbortSignal;
  onEvent?: (event: TurnEvent) => void;
  /** 当前题已处理或面试已结束时的答疑。 */
  followupOnly?: boolean;
}

export interface RunOutcome {
  action: "answer" | "followup";
  evaluation?: Evaluation;
  reply?: string;
}

/** 一场面试的运行时状态。evaluation 与 emit 都**按会话各存一份**，不跨会话共享。 */
interface SessionRuntime {
  workspace: string;
  lane: AgentLane;
  evaluation: Evaluation | null;
  emit: (event: TurnEvent) => void;
}


/**
 * 把请求的 signal 与一个总超时合起来，交给 pi。
 *
 * pi 是从 **Context** 里读中断信号的（`context.abortSignal`），光做
 * `signal?.throwIfAborted()` 只是在开头检查一次 —— 用户点「取消」之后模型照样跑、
 * token 照样烧，工具调用也不会停。旧版还有个 90 秒的兜底，
 * 换成 harness 之后一起丢了，这里补回来。
 */
function contextWithSignal(signal: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("AI 响应超时")), timeoutMs);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  }
  return {
    context: withAbortSignal(controller.signal, AGENT_CONTEXT),
    done: () => clearTimeout(timer),
  };
}

const SYSTEM_PROMPT = renderPrompt("chat/system-prompt");

export class InterviewChatAgent {
  readonly #models: any;
  readonly #model: any;
  readonly #runtimes = new Map<string, Promise<SessionRuntime>>();

  constructor({ config }: { config: ServiceConfig }) {
    assertConfigured(config);
    const runtime = makeModels(config);
    this.#models = runtime.models;
    this.#model = runtime.model;
  }

  async run({ session, text, signal, onEvent = () => {}, followupOnly = false }: RunInput): Promise<RunOutcome> {
    signal?.throwIfAborted();
    const runtime = await this.#runtimeFor(session);
    // 每次 run 重置：本轮有没有提交点评，是回答/追问的唯一判据
    runtime.evaluation = null;
    runtime.emit = onEvent;

    const question = session.currentQuestion;
    const facts = question ? projectEvidenceBlock(projectEvidence(session, question)) : "";
    const prompt = [
      renderPrompt("chat/input#1", { v1: question?.title || "（尚未出题）" }),
      renderPrompt("chat/input#2", { v1: question?.prompt || question?.title || "无" }),
      renderPrompt("chat/input#3", { v1: question?.standardAnswer || "无" }),
      ...(facts ? [facts] : []),
      renderPrompt("chat/input#4", { v1: text }),
      ...(followupOnly ? [renderPrompt(session.status === "completed" ? "chat/input#5" : "chat/input#6")] : []),
    ].join("\n");

    // 把中断信号与总超时一起交给 pi —— 它从 Context 里读 abortSignal。
    // 只做 throwIfAborted 不够：那是开头检查一次，用户点「取消」之后模型照样跑完、token 照烧。
    const { context, done } = contextWithSignal(signal, 120_000);
    try {
      await compactIfNeeded(runtime.lane, context);
      const result = await runtime.lane.prompt(prompt, undefined, context);
      assertRunSucceeded(result);

      if (runtime.evaluation) return { action: "answer", evaluation: runtime.evaluation };
      return { action: "followup", reply: await readTurnReply(runtime.lane) };
    } catch (error) {
      // 请求的 Context 已被中止，清理必须使用独立 Context，否则操作会一直占用 lane。
      await runtime.lane.abort(AGENT_CONTEXT);
      throw error;
    } finally {
      done();
    }
  }

  /** 会话结束时释放（丢弃或结束面试） */
  forget(sessionId: string): void {
    this.#runtimes.delete(sessionId);
  }

  #runtimeFor(session: Session): Promise<SessionRuntime> {
    let pending = this.#runtimes.get(session.id);
    if (!pending) {
      pending = this.#create(session).catch((error) => {
        this.#runtimes.delete(session.id);
        throw error;
      });
      this.#runtimes.set(session.id, pending);
    }
    return pending;
  }

  /**
   * 一场面试只建一次运行时：工作目录、JSONL 会话、harness、lane 都复用。
   *
   * 工作目录从建会话时的持久化快照还原，首次回答与重启恢复使用相同规则。
   */
  async #create(session: Session): Promise<SessionRuntime> {
    const workspace = prepareWorkspace({
      sessionId: session.id,
      resumePath: session.resumePath,
      jdPath: session.jdPath,
      skillSnapshot: session.skillSnapshot,
      resumeExcerpt: session.resumeExcerpt,
      jdExcerpt: session.jdExcerpt,
    });
    const sessionEnv = createEnv(workspace);
    const toolEnv = createToolEnv(workspace);
    const repo = createSessionRepo(sessionEnv);
    const piSession = await openOrCreateSession(repo, { sessionId: session.id, cwd: workspace });

    // 先建状态箱，再订阅事件 —— 监听器闭包要写到 runtime 自己的那份上
    const state = { evaluation: null as Evaluation | null, emit: (_event: TurnEvent) => {} };
    const tools = buildTools({ onSubmitEvaluation: (evaluation) => { state.evaluation = evaluation; } });

    const level = session.settings?.level ?? "junior";
    const grading = renderPrompt("interview/session-design#" + level);
    const { harness, open } = await AgentHarness.create(
      {
        session: piSession,
        models: this.#models,
        model: this.#model,
        tools,
        toolContext: { env: toolEnv },
        systemPrompt: `${SYSTEM_PROMPT}\n本场岗位等级：${level}。${grading}\n评分按该等级与题干实际范围。${session.settings?.full ? "\n面试进行中不公开点评、分数或标准答案。面试未结束且候选人求答案时告知结束后查看，仍可解释题意。结束后的答疑可展开。" : ""}\n\n本场固定评分规则（必须遵守）：\n${fs.readFileSync(path.join(workspace, "prompts/interviewer.md"), "utf8")}`,
      },
      AGENT_CONTEXT,
    );

    harness.events.on("message_update", (event: any) => {
      const delta = event?.event;
      if (delta?.type === "text_delta" && delta.delta) state.emit({ type: EVENT.draft, kind: "followup", content: delta.delta });
    });
    harness.events.on("tool_start", (event: any) => state.emit({ type: EVENT.tool, name: event?.toolName }));

    const lane = await harness.lane("main", AGENT_CONTEXT);
    if (open.length) await lane.abort(AGENT_CONTEXT);
    return Object.assign(state, { workspace, lane });
  }
}
