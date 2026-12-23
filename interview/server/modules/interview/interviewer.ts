import { readPrompt, renderPrompt } from "../../infra/prompts.ts";
import { apiUrl } from "../../infra/config/index.ts";
import { MAX_PROSE_LINES, normalizeAnchor } from "../archive/format.ts";
import { answerFramework, type AnswerFramework } from "./framework.ts";
import { factsCatalogText, findProjectFact, matchProjectFact, readProjectFacts, type ProjectFact } from "./project-facts.ts";
import { resumeForPrompt } from "./plan.ts";
import { friendlyNetworkError, httpStatusHint } from "../../infra/network.ts";
import type { ServiceConfig } from "../../infra/config/index.ts";
import type { Focus, Session, SessionProgressItem, SessionWithFocus, TopicSeries } from "../../../shared/types.ts";

/** 目标岗位就选这个文件时，等同「简历深挖」：不注入 JD，只按简历出题 */
const RESUME_DEEP_DIVE_NAME = "简历深挖";

/**
 * 出题只需要「库里有哪些分类与章节」—— 按结构收窄，不要求整个题库索引。
 * 这样调用方（含测试）不必为了问一道题去建库、刷索引、配向量服务。
 */
export interface TopicSource {
  topics(): TopicSeries[];
}

/**
 * 分类/点评/查重/总评这些要求判定稳定的调用用低温；
 * 出题、出卷、重写要用高温，否则同样的输入会反复给出同一批题。
 */
/** 限流与 5xx 之外的重试没意义，用这个标记告诉上层「别再试了」 */
type RetryableError = Error & { retryable?: boolean };

/** JSON 解析失败时把模型原文挂上去，调用方要能分清「没按 JSON 回」和「JSON 坏了」 */
type JsonError = Error & { raw?: string };

/** 对话接口的响应体（只声明用到的字段） */
interface ChatPayload {
  choices?: Array<{ message?: { content?: string } }>;
  usage?: unknown;
}

const STABLE_TEMPERATURE = 0.35;
const CREATIVE_TEMPERATURE = 0.85;

/**
 * 判重、章节匹配这类小 JSON 调用的输出预算。
 * 不能抠到 64：推理型模型先把预算花在思考上，正文一行没写就到顶，content 为空——
 * parseJson 报「模型未返回 JSON 对象」，且每次如此（重试也一样）。流式回答本身没问题，
 * 于是表现为「回答结束后在归档这步必炸」。放宽的只是上限，模型写完 `}` 就停，实际用量不变。
 */
const SMALL_JSON_MAX_TOKENS = 512;

/** 判重的候选列表更长，推理型模型容易把预算花在思考上，正文为空 */
const DUPLICATE_MAX_TOKENS = 1_200;

/** 出题和整卷生成比短 JSON 判断慢，按任务给足读取响应体的时间。 */
const CHAT_TIMEOUT_MS: Record<string, number> = {
  question: 120_000,
  question_hr: 120_000,
  paper: 180_000,
  outline: 120_000,
};

/**
 * 候选人定位：应届生 / 初级工程师。
 * 题目以校招和初级面试的常见问题为主，不为了显得专业去考源码、冷门 API 或复杂架构。
 */
const DIFFICULTY_GUIDE = renderPrompt("interview/difficulty-guide");

/** 只带已经问过的标题，提醒出题避免重复。 */
function askedBlock(session: SessionWithFocus): string {
  const asked = (session.askedQuestions ?? []).filter(Boolean);
  if (!asked.length) return "";
  return renderPrompt("interview/asked#main", { v1: asked.map((title) => `- ${title}`).join("\n") });
}

/** 把「本轮只考哪个考点」写进提示词；第二轮起要求换角度深挖，而不是再问一遍同一个事实 */
function focusBlock(next: Focus | undefined): string {
  if (!next?.label) return "";
  const round = (next.round ?? 1) > 1 ? `，第 ${next.round} 轮` : "";
  const phase = next.phase === "basics" ? "基础知识（八股）"
    : next.phase === "view" ? "开放看法"
      : next.phase === "project" ? "项目经历" : "";
  return renderPrompt("interview/focus#main", { v1: next.index, v2: next.total, v3: round, v4: phase ? `［${phase}］` : "", v5: next.label, v6: next.section ? renderPrompt("interview/focus#yes", { v1: next.section }) : "", v7: next.intent ? renderPrompt("interview/focus#yes-2", { v1: next.intent }) : "", v8: (next.round ?? 1) > 1 ? renderPrompt("interview/focus#yes-3") : "" });
}

/** 把本轮要覆盖的多个考点写成清单（书面测评一次出多题时用） */
function focusListBlock(list: Focus[] = []): string {
  if (!list.length) return "";
  return renderPrompt("interview/focus-list#main", { v1: list.map((item) => `${item.index}. ${item.label}${item.intent ? `——${item.intent}` : ""}`).join("\n") });
}

/** 有考点计划时只发该考点相关的那一段简历；没有就退回整篇 */
function resumeBlock(session: SessionWithFocus): string {
  return renderPrompt("interview/resume-context#main", { v1: session.resumeSnippet ? renderPrompt("interview/resume-context#yes", { v1: session.resumeSnippet }) : renderPrompt("interview/resume-context#no", { v1: session.resumeExcerpt }) });
}

/**
 * 标准答案要像面试现场的口述稿，而不是知识笔记：
 * 不同场景给不同骨架，并要求核心点少、句子完整、方便记忆。
 */
function answerSceneBlock(session: SessionWithFocus, phase?: Focus["phase"]): string {
  const readable = renderPrompt("interview/answer-style#readable");
  // 八股口径：岗位定制的第一阶段与简历深挖的技能方向共用同一套写法
  if (session.mode === "jd" && (phase === "basics" || (isResumeDeepDive(session) && (!session.resumeFocus || session.resumeFocus === "skill")))) {
    return renderPrompt("interview/answer-style#main", { v1: readable });
  }
  // 岗位定制最后阶段考看法：讲自己的判断和理由，不背概念
  if (session.mode === "jd" && phase === "view") {
    return renderPrompt("interview/answer-style#2", { v1: readable });
  }
  if (session.mode === "jd") {
    // 重写标准答案时拿不到本轮考点，这里兼容项目题与八股题两种口径
    return renderPrompt("interview/answer-style#3", { v1: readable });
  }
  return renderPrompt("interview/answer-style#4", { v1: readable });
}

/**
 * 岗位定制下是否「简历深挖」：没选目标岗位，或选的文件本身就是「简历深挖」。
 * 这两种情况都不该把 JD 内容塞进提示词，只看简历。
 */
export function isResumeDeepDive(session: SessionWithFocus): boolean {
  if (session.mode !== "jd") return false;
  const jdPath = String(session.jdPath ?? "").trim();
  if (!jdPath) return true;
  const baseName = jdPath.split(/[\\/]/u).pop() ?? "";
  return baseName.replace(/\.[^.]+$/u, "") === RESUME_DEEP_DIVE_NAME;
}

/**
 * 简历深挖的聚焦方向：技能看专业技能板块（出八股题），项目看实习/项目经历板块。
 * 选了具体岗位时不限板块（按 JD 正常考察），这条约束不注入。
 */
function resumeScopeBlock(session: SessionWithFocus): string {
  if (!isResumeDeepDive(session) || session.settings?.full) return "";
  if (session.resumeFocus === "project") {
    return renderPrompt("interview/resume-scope#main");
  }
  return renderPrompt(session.resumeFocus === "mixed" ? "interview/resume-scope#mixed" : "interview/resume-scope#2");
}

/**
 * 从模型回复里抠出那个 JSON 对象。
 *
 * **不能**取「第一个 `{` 到最后一个 `}`」：模型常在 JSON 后面再补一句说明，
 * 那句话里只要也带个 `}`，切片就会多出一截尾巴，`JSON.parse` 直接报
 * 「Unexpected non-whitespace character after JSON」。所以按括号配对找**第一个完整的对象**，
 * 配平时要跳过字符串里的花括号和转义序列——简历 HTML 里 `<style>.a{...}</style>` 这种一抓一大把。
 */
export function parseJson(text: string): any {
  const cleaned = String(text ?? "").replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const start = cleaned.indexOf("{");
  if (start < 0) throw new Error("模型未返回 JSON 对象");

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < cleaned.length; index += 1) {
    const char = cleaned[index];
    if (escaped) { escaped = false; continue; }
    if (char === "\\") { escaped = true; continue; }
    if (char === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return JSON.parse(cleaned.slice(start, index + 1));
    }
  }
  throw new Error("模型返回的 JSON 不完整");
}

/** 结构化面试客户端：出题、考点计划、判重、重写标准答案和总评。 */
export class InterviewAgent {
  readonly config: ServiceConfig;
  readonly questionIndex: TopicSource;

  constructor({ config, questionIndex }: { config: ServiceConfig; questionIndex: TopicSource }) {
    this.config = config;
    this.questionIndex = questionIndex;
  }

  /**
   * 发一次对话请求，失败重试一次。
   *
   * 重试的是「再问一次就好」的那类失败：模型偶发会在 JSON 模式下回一段散文
   * （实测在多轮对话里遇到过，同样的请求换一次就正常），以及网络抽一下。
   * 没有这层重试，用户会在对话框里看到「这次没成功：模型未返回 JSON 对象」，
   * 而且是碰运气式的——同一句话有时行有时不行，最难排查。
   */
  async #chat(messages: any[], temperature = STABLE_TEMPERATURE, options: any = {}): Promise<any> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        return await this.#chatOnce(messages, temperature, { ...options, attempt });
      } catch (error) {
        lastError = error;
        console.warn(JSON.stringify({ event: "ai_interaction", operation: options.operation ?? "chat", status: "error", attempt, retryable: (error as RetryableError).retryable !== false }));
        if ((error as RetryableError).retryable === false) break;
      }
    }
    throw lastError;
  }

  /** 真正发请求的那一次；重试策略在 #chat 里 */
  async #chatOnce(messages: any[], temperature = STABLE_TEMPERATURE, { operation = "chat", maxTokens = 1_600, attempt = 1 }: { operation?: string; maxTokens?: number; attempt?: number } = {}): Promise<any> {
    if (!this.config.baseUrl || !this.config.apiKey || !this.config.model) {
      throw new Error("尚未配置 INTERVIEW_CHAT_BASE_URL / API_KEY / MODEL");
    }
    const url = apiUrl(this.config.baseUrl, "chat/completions");
    const startedAt = Date.now();
    let response;
    let responseText: string;
    const controller = new AbortController();
    const timeoutMs = CHAT_TIMEOUT_MS[operation] ?? 60_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.config.apiKey}` },
        body: JSON.stringify({
          model: this.config.model,
          temperature,
          response_format: { type: "json_object" },
          max_tokens: maxTokens,
          messages,
        }),
        signal: controller.signal,
      });
      responseText = await response.text();
    } catch (error) {
      if ((error as RetryableError)?.name === "AbortError") {
        const timeout = new Error(`对话模型响应超时（${Math.round(timeoutMs / 1_000)} 秒），请检查模型服务或稍后重试`) as RetryableError;
        timeout.retryable = true;
        throw timeout;
      }
      // 网络不可用：别把 undici 的 "fetch failed" 直接甩给用户
      throw new Error(friendlyNetworkError(error, { what: "对话模型服务", url }) ?? (error as Error).message);
    } finally { clearTimeout(timer); }
    if (!response.ok) {
      const error = new Error(`对话模型返回 HTTP ${response.status}${httpStatusHint(response.status)}：${responseText.slice(0, 300)}`) as RetryableError;
      error.retryable = response.status === 429 || response.status >= 500;
      throw error;
    }
    let payload: ChatPayload;
    try { payload = JSON.parse(responseText) as ChatPayload; }
    catch { throw new Error("对话模型返回的不是合法 JSON（可能网络中断），请重试"); }
    const content = payload.choices?.[0]?.message?.content ?? "";
    try {
      const result = parseJson(content);
      console.info(JSON.stringify({
        event: "ai_interaction", operation, promptVersion: `${operation}-v1`, model: this.config.model,
        durationMs: Date.now() - startedAt, attempt, usage: payload.usage ?? null,
      }));
      return result;
    } catch (error) {
      // 把原文挂上：调用方要能分清「模型压根没按 JSON 回」和「JSON 坏了」——
      // 前者是可以兜的（它就是说了段话），后者只能报错。
      (error as JsonError).raw = content;
      throw error;
    }
  }

  /** 单轮的便捷写法：一段系统提示 + 一句用户话 */
  async #json(system: string, user: string, temperature = STABLE_TEMPERATURE, options: any = {}): Promise<any> {
    return this.#chat([{ role: "system", content: system }, { role: "user", content: user }], temperature, options);
  }

  /** 按调用方给出的先后顺序，从题目或考点定位项目事实。 */
  #forceProjectFacts(session: SessionWithFocus, matchTexts: (string | undefined)[]): { fact: ProjectFact | null; facts: ProjectFact[] } {
    const facts = readProjectFacts(session.resumePath);
    if (!facts.length) return { fact: null, facts };
    for (const text of matchTexts) {
      if (!text) continue;
      const hit = matchProjectFact(facts, text);
      if (hit) return { fact: hit, facts };
    }
    return { fact: null, facts };
  }

  /** 答案优化时，允许模型从目录选择一份项目资料。 */
  async #jsonWithProjectFacts(system: string, user: string, temperature: number, options: any, resumePath?: string): Promise<any> {
    const facts = readProjectFacts(resumePath);
    if (!facts.length) return this.#json(system, user, temperature, options);
    const withCatalog = `${system}\n\n【可查阅的项目资料】\n如果本题涉及下面某个项目、需要核对其真实模块/技术/数据，请先只返回 JSON：{"readProject":"项目名"}（不要附带其他字段），系统会把该项目的详细事实发给你；不需要或不涉及就直接按要求返回最终 JSON。最多查阅 1 个项目。\n${factsCatalogText(facts)}`;
    const first = await this.#json(withCatalog, user, temperature, options);
    const askedToRead = typeof first?.readProject === "string" && !first.title && !first.standardAnswer;
    if (!askedToRead) return first;
    const requested = String(first.readProject).trim();
    const fact = findProjectFact(facts, requested);
    if (!fact) {
      return this.#json(
        `${system}\n\n【项目资料查询】没有找到该项目的资料，请直接按要求返回最终 JSON，不要再请求查阅。`,
        `${user}\n\n（未找到名为「${requested}」的项目资料）`,
        temperature, options,
      );
    }
    const userWithFacts = `${user}\n\n【已查阅项目事实 · ${fact.name}】\n${fact.content}\n\n请基于以上事实返回最终 JSON，不要输出 readProject 字段。`;
    return this.#json(
      `${system}\n\n【项目资料已提供】请直接按要求返回最终 JSON，不要再请求查阅。`,
      userWithFacts,
      temperature, options,
    );
  }

  /** 模型漏掉框架时，用同一模型只判断这道题；仍无有效结果就如实失败。 */
  async chooseFramework(question: string): Promise<AnswerFramework> {
    if (!question.trim()) throw new Error("题干为空，无法判断答题框架");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await this.#json(
        renderPrompt("interview/framework#classify-system"),
        renderPrompt("interview/framework#classify-input", { v1: question }),
        STABLE_TEMPERATURE, { operation: "framework", maxTokens: SMALL_JSON_MAX_TOKENS },
      );
      const framework = answerFramework(result.framework);
      if (framework) return framework;
    }
    throw new Error("模型未能判断答题框架，请重试出题");
  }

  async #ensureFramework(result: Record<string, unknown>): Promise<void> {
    result.framework = answerFramework(result.framework)
      ?? await this.chooseFramework(String(result.prompt ?? result.title ?? ""));
  }

  /**
   * 人事面试（行为面）：问经历、动机、协作、稳定性这类问题，不问技术细节。
   * 标准答案写成候选人**当场会说的第一人称口语**，不是分点笔记——行为面背要点没用，
   * 面试官要听的是你怎么把事情讲下来。
   */
  async #generateHrQuestion({ session, allowEnd = false }: { session: SessionWithFocus; allowEnd?: boolean }): Promise<unknown> {
    const system = renderPrompt("interview/hr-question#system", { v1: MAX_PROSE_LINES }) + settingsPrompt(session) + wordingPrompt(session) + "\n" + renderPrompt("interview/framework#system") + endPrompt(session, allowEnd, Boolean(session.adaptiveContext));
    const user = renderPrompt("interview/hr-question#user", { v1: session.jdExcerpt ? renderPrompt("interview/hr-question#user-yes", { v1: session.jdExcerpt.slice(0, 2_000) }) : "", v2: resumeBlock(session), v3: focusBlock(session.nextFocus), v4: askedBlock(session) });

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const result = await this.#json(system, user + adaptiveInput(session) + (allowEnd ? progressBlock(session.progress) : ""), CREATIVE_TEMPERATURE, { operation: "question_hr", maxTokens: 1_800 });
      if (allowEnd) {
        const ended = interviewEndSignal(result);
        if (ended) return ended;
      }
      if (session.adaptiveContext && result.followup === false) return null;
      result.followupDepth = session.adaptiveContext?.depth ?? 0;
      result.standardAnswer = result.standardAnswer ?? result.standard_answer;
      // 模型不一定保留反引号，代码里统一成最初那版锚点写法
      result.standardAnswer = normalizeAnchor(String(result.standardAnswer ?? ""));
      const broken = !result.title?.match(/[？?]$/u) || !result.standardAnswer ? "模型生成的题目结构不完整" : "";
      if (!broken) { await this.#ensureFramework(result); return result; }
      if (attempt === 2) throw new Error(broken);
    }
    throw new Error("模型生成的题目结构不完整");
  }

  async #generateCodingQuestion(session: SessionWithFocus) {
    if (session.adaptiveContext) {
      const result = await this.#json(
        renderPrompt("interview/coding#system", {
          kind: session.currentQuestion?.topic === "SQL" ? "sql" : "algorithm",
          difficulty: session.settings?.codingDifficulty ?? "依据岗位等级",
        }) + settingsPrompt(session) + wordingPrompt(session) + "\n" + renderPrompt("interview/framework#system")
          + "\n这是对原编码题的口头追问。继续讨论候选人自己的解法、正确性或边界，只选一项。保留原题，不另外生成编程任务或样例。",
        String(session.currentQuestion?.prompt ?? "") + adaptiveInput(session),
        CREATIVE_TEMPERATURE, { operation: "question", maxTokens: 1800 },
      );
      if (result.followup === false) return null;
      if (![result.title, result.prompt, result.standardAnswer].every(item => typeof item === "string" && item.trim())) {
        throw new Error("模型没有返回完整的编码追问");
      }
      await this.#ensureFramework(result);
      return {
        title: result.title, prompt: result.prompt, standardAnswer: normalizeAnchor(result.standardAnswer),
        series: "编码", topic: session.currentQuestion?.topic ?? "算法", followupDepth: session.adaptiveContext.depth,
        framework: result.framework,
      };
    }
    const index = session.codingIndex ?? 0;
    const level = session.settings?.level;
    const difficulty = session.settings?.full
      ? level === "senior" ? "hard" : level === "mid" ? "medium" : "easy"
      : session.settings?.codingDifficulty ?? "easy";
    const kind = session.settings?.full ? (index % 2 === 0 ? "algorithm" : "sql") : session.settings?.codingType ?? "algorithm";
    const choices = readPrompt(`interview/${kind === "algorithm" ? "hot100" : "sql-catalog"}`)
      .trim().split("\n").map(line => line.trim()).filter(line => line.startsWith(difficulty + " "));
    const available = choices.filter(line => {
      const identifier = kind === "algorithm" ? "Hot 100 #" + line.split(" ")[1] : line.slice(difficulty.length + 1);
      return !(session.askedQuestions ?? []).some(title => title.includes(identifier));
    });
    const pool = available.length ? available : choices;
    if (!pool.length) throw new Error("当前难度没有可选的编码题目");
    const selected = pool[index % pool.length];
    const [, id, slug] = selected.split(" ");
    const task = kind === "algorithm" ? slug : selected.slice(difficulty.length + 1);
    const source = kind === "algorithm" ? `Hot 100 #${id}` : "SQL · " + task;
    const result = await this.#json(
      renderPrompt("interview/coding#system", { kind, difficulty }) + wordingPrompt(session) + "\n" + renderPrompt("interview/framework#system"),
      renderPrompt("interview/coding#input", { task }),
      CREATIVE_TEMPERATURE, { operation: "question", maxTokens: 2800 },
    );
    if (![result.title, result.prompt, result.standardAnswer].every(item => typeof item === "string" && item.trim())) {
      throw new Error("模型没有返回完整的编码题");
    }
    const link = kind === "algorithm" ? `\n\n[原题](https://leetcode.com/problems/${slug}/)` : "";
    await this.#ensureFramework(result);
    return {
      title: `[${source}] ${result.title}`, prompt: `**${source}**\n\n${result.prompt}${link}`,
      standardAnswer: normalizeAnchor(result.standardAnswer),
      series: "编码", topic: kind === "algorithm" ? "算法" : "SQL",
      framework: result.framework,
    };
  }

  async generateQuestion({ session, allowEnd = false }: { session: SessionWithFocus; allowEnd?: boolean }): Promise<any> {
    if (session.mode === "coding" && session.settings) return this.#generateCodingQuestion(session);
    if (session.mode === "hr") return this.#generateHrQuestion({ session, allowEnd });
    // 岗位定制模式没有指定章节，由模型判断这道题该归到哪个章节与分类
    const jdMode = session.mode === "jd";
    // 简历深挖：目标岗位为空或就是「简历深挖」文件，不注入 JD，只按简历板块出题
    const full = Boolean(session.settings?.full);
    const deepDive = isResumeDeepDive(session) && !full;
    const openCatalog = jdMode || full;
    // 岗位定制的考点计划分三段：基础知识（八股）→ 项目经历 → 看法
    const phase = session.adaptiveContext?.phase ?? (session.settings?.full || (jdMode && (!deepDive || session.resumeFocus === "mixed")) ? session.nextFocus?.phase : undefined);
    // 技能方向的八股题不能滑回项目经历；看法题同理，不绑定某个项目
    const skillFocus = (deepDive && (!session.resumeFocus || session.resumeFocus === "skill"))
      || phase === "basics" || phase === "view";
    const jdExcerpt = deepDive ? "" : session.jdExcerpt;
    // 「不指定章节」的两种：岗位定制（分类也归模型挑）和「全部」（分类由会话定、章节在本分类里挑）
    const openMode = openCatalog || !String(session.chapterPath ?? "").trim();
    // 分类连同其下已有章节一起给它：只给分类名的时候，模型看不见「集合」「多线程」已经存在，
    // 会把跨两章的问题合并成一个新章节名（实测造出过「Java 集合与并发」），于是知识库越分越碎。
    // 岗位定制给全部分类；「全部」只给会话选定的那一个，免得题被归到别的分类下。
    const catalog = openCatalog
      ? this.questionIndex.topics()
      : (openMode ? this.questionIndex.topics().filter((item) => item.name === session.series) : []);
    const seriesNames = catalog.map((item) => item.name);
    const chapterCatalog = catalog
      .map((item) => `- ${item.name}：${(item.chapters ?? []).map((chapter) => chapter.name).join("、")}`)
      .join("\n");
    // 「全部」模式下分类是锁死的，列章节名就够。带上「分类：」前缀会被模型照抄进 topic
    // （实测返回过「Agent 开发：langgraph」），那会新建出一个带前缀的章节文件。
    const scopedChapterNames = (catalog[0]?.chapters ?? []).map((chapter) => chapter.name).join("、");

    const system = renderPrompt("interview/question#system", { v1: full ? renderPrompt("interview/session-design#full-question", { mode: session.mode, phase: phase ?? "通用" }) : deepDive ? renderPrompt("interview/question#system-yes", { v1: session.resumeFocus === "mixed" ? renderPrompt("interview/resume-scope#mixed") : session.resumeFocus === "project" ? renderPrompt("interview/question#system-yes-yes") : renderPrompt("interview/question#system-yes-no") }) : renderPrompt("interview/question#system-no", { v1: jdMode ? renderPrompt("interview/question#system-no-yes", { v1: phase === "basics" ? renderPrompt("interview/question#system-no-yes-yes") : renderPrompt("interview/question#system-no-yes-no", { v1: phase === "view" ? renderPrompt("interview/question#system-no-yes-no-yes") : renderPrompt("interview/question#system-no-yes-no-no") }) }) : renderPrompt("interview/question#system-no-no", { v1: openMode ? renderPrompt("interview/question#system-no-no-yes", { v1: session.series }) : renderPrompt("interview/question#system-no-no-no") }) }), v2: difficultyGuide(session), v3: answerSceneBlock(session, phase), v4: phase === "view" ? renderPrompt("interview/question#system-yes-2") : renderPrompt("interview/question#system-no-2", { v1: skillFocus ? renderPrompt("interview/question#system-no-yes-2") : renderPrompt("interview/question#system-no-no-2") }), v5: openMode ? renderPrompt("interview/question#system-yes-3", { v1: openCatalog ? renderPrompt("interview/question#system-yes-yes-2", { v1: seriesNames.join("、"), v2: chapterCatalog }) : renderPrompt("interview/question#system-yes-no-2", { v1: scopedChapterNames ? renderPrompt("interview/question#system-yes-no-yes", { v1: scopedChapterNames }) : renderPrompt("interview/question#system-yes-no-no") }) }) : renderPrompt("interview/question#system-no-3"), v6: jdExcerpt ? renderPrompt("interview/question#system-yes-4") : "", v7: session.resumeFocus === "mixed" && deepDive ? "" : resumeScopeBlock(session), v8: session.skillSnapshot });
    // 顺序是有意的：模式/简历/JD 在一次会话里都不变，放前面才能命中上下文缓存；
    // 每次都变的「已问过的题」追加在最末尾，只让尾巴变化。
    const user = renderPrompt("interview/question#user", { v1: full ? "面试方式：完整模拟\n" : jdMode ? renderPrompt("interview/question#user-yes") : renderPrompt("interview/question#user-no", { v1: openMode ? renderPrompt("interview/question#user-no-yes", { v1: session.series }) : renderPrompt("interview/question#user-no-no", { v1: session.series, v2: session.chapterPath }) }), v2: session.mode, v3: jdExcerpt && !(jdMode && session.nextFocus) ? renderPrompt("interview/question#user-yes-2", { v1: jdExcerpt }) : "", v4: resumeBlock(session), v5: focusBlock(session.nextFocus), v6: askedBlock(session) });

    // 出题走高温，偶尔会漏字段（实测漏过 topic）。给它一次补的机会，别让整道题出不来。
    const fullQuestionRule = full ? "\n" + renderPrompt("interview/session-design#full-technical-question") : "";
    let retryFeedback = "";
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const result = await this.#json(
        system + settingsPrompt(session) + wordingPrompt(session) + fullQuestionRule + "\n" + renderPrompt("interview/framework#system") + endPrompt(session, allowEnd, Boolean(session.adaptiveContext)),
        user + adaptiveInput(session) + (allowEnd ? progressBlock(session.progress) : "") + retryFeedback, CREATIVE_TEMPERATURE, { operation: "question", maxTokens: 1_800 },
      );
      if (allowEnd) {
        const ended = interviewEndSignal(result);
        if (ended) return ended;
      }
      if (session.adaptiveContext && result.followup === false) return null;
      result.standardAnswer = result.standardAnswer ?? result.standard_answer;
      // 模型不一定保留反引号，代码里统一成最初那版锚点写法
      result.standardAnswer = normalizeAnchor(String(result.standardAnswer ?? ""));
      result.followupDepth = session.adaptiveContext?.depth ?? 0;
      result.phase = phase ?? (deepDive && session.resumeFocus === "skill" ? "basics" : deepDive && session.resumeFocus === "project" ? "project" : undefined);
      const title = typeof result.title === "string" ? result.title.trim() : "";
      const broken = !/[？?]$/u.test(title) || !result.standardAnswer
        ? "模型生成的题目结构不完整"
        : (full && /^(?:请)?(?:用.{0,12}(?:分钟|秒))?(?:简要|简单)?(?:说明原因|原因是什么|为什么(?:会这样)?|怎么做|有什么区别)[呢吗]?[？?]$/u.test(title.replace(/\s+/g, ""))
          ? "题干缺少考察对象，请明确指出考察对象并写出完整问题"
          : openMode && !String(result.topic ?? "").trim() ? "模型没有给出这道题归属的章节" : "");
      if (!broken) {
        if (full) {
          result.title = title;
          result.prompt = title;
        }
        await this.#ensureFramework(result);
        if (!skillFocus) await this.#groundProjectAnswer(session, result);
        return result;
      }
      if (attempt === 2) throw new Error(broken);
      retryFeedback = `\n\n上一次出题未通过校验：${broken}。保持本轮考点，重新生成完整题目。`;
    }
    throw new Error("模型生成的题目结构不完整");
  }

  /** 题干和框架确定后，按最终题目对应的项目核实参考答案。 */
  async #groundProjectAnswer(session: SessionWithFocus, question: Record<string, any>): Promise<void> {
    const projectScope = question.phase === "project" || session.series === "我的项目";
    const { fact } = this.#forceProjectFacts(session, [
      `${question.title}\n${question.prompt ?? ""}`,
      projectScope ? session.nextFocus?.anchor : undefined,
      projectScope ? session.chapterPath : undefined,
    ]);
    if (!fact) return;
    const result = await this.#json(
      renderPrompt("interview/project-answer#system", {
        framework: question.framework, style: answerSceneBlock(session, question.phase),
      }),
      renderPrompt("interview/project-answer#input", {
        question: String(question.prompt ?? question.title), resume: resumeBlock(session), facts: fact.content,
      }),
      STABLE_TEMPERATURE, { operation: "project_answer", maxTokens: 1_800 },
    );
    if (typeof result.standardAnswer !== "string" || !result.standardAnswer.trim()) {
      throw new Error("模型未生成项目参考答案，请重试出题");
    }
    question.standardAnswer = normalizeAnchor(result.standardAnswer);
  }

  /**
   * 把简历 + JD 拆成**按面试顺序**的有序考点表（一次调用）。
   * 只要结构、不产标准答案，所以不注入格式规范快照——输入能省一半以上。
   */
  async outlineResume({ session }: { session: SessionWithFocus }): Promise<unknown> {
    if (session.settings?.full || !isResumeDeepDive(session)) return this.#outlineJob(session);
    const focus = session.resumeFocus ?? "skill";
    const sectionScope = renderPrompt("interview/resume-outline#sectionScope", { v1: focus === "mixed" ? renderPrompt("interview/resume-outline#sectionScope-mixed") : focus === "project" ? renderPrompt("interview/resume-outline#sectionScope-yes") : renderPrompt("interview/resume-outline#sectionScope-no") });
    // 项目方向照简历的先后顺序问，考的是经历真假，不是背模板
    const projectRule = renderPrompt("interview/resume-outline#projectRule", { v1: focus !== "skill" ? renderPrompt("interview/resume-outline#projectRule-yes") : renderPrompt("interview/resume-outline#projectRule-no") });
    return this.#json(
      renderPrompt(focus === "mixed" ? "interview/resume-outline#mixed-system" : "interview/resume-outline#system", { v1: sectionScope, v2: difficultyGuide(session), v3: projectRule }) + settingsPrompt(session),
      renderPrompt("interview/resume-outline#input", { v1: session.resumeExcerpt }),
      STABLE_TEMPERATURE,
      // 推理型模型会先把预算花在思考上：给 1500 时正文为空、JSON 解析失败（实测考点计划一直生不出来）
      { operation: "outline", maxTokens: 4_000 },
    );
  }

  /**
   * 岗位定制的提纲：按真实面试顺序拆三段 —— 基础知识（八股）→ 项目经历 → 看法题。
   *
   * 以前只按简历板块拆，导致整场面试全是项目题；JD 里要求的技术栈反而没被考到。
   * 八股占比最多，项目次之，最后留两条开放题看表达和判断。
   */
  async #outlineJob(session: SessionWithFocus): Promise<unknown> {
    return this.#json(
      renderPrompt("interview/job-outline#system", { v1: difficultyGuide(session) }) + settingsPrompt(session),
      renderPrompt("interview/job-outline#input", { v1: session.resumeExcerpt, v2: session.jdExcerpt }),
      STABLE_TEMPERATURE,
      // 同上：推理型模型思考会吃掉预算，给少了正文为空
      { operation: "outline", maxTokens: 4_000 },
    );
  }

  async generatePaper({ session, count }: { session: SessionWithFocus; count: number }): Promise<any[]> {
    const openChapter = !session.chapterPath;
    const catalog = this.questionIndex.topics();
    const chapters = catalog.find((item) => item.name === session.series)?.chapters.map((item) => item.name) ?? [];
    const result = await this.#json(
      renderPrompt("interview/paper#system", { v1: count, v2: difficultyGuide(session), v3: session.settings?.full ? renderPrompt("interview/paper#full", { catalog: catalog.map(({ name, chapters }) => name + "：" + chapters.map(c => c.name).join("、")).join("\n") }) : openChapter ? renderPrompt("interview/paper#system-yes", { v1: session.series, v2: chapters.join("、") || "无" }) : "", v4: session.skillSnapshot }) + settingsPrompt(session) + wordingPrompt(session) + "\n" + renderPrompt("interview/framework#system"),
      renderPrompt("interview/paper#input", { v1: session.series, v2: session.chapterPath, v3: session.resumeExcerpt, v4: session.jdExcerpt ? renderPrompt("interview/paper#input-yes", { v1: session.jdExcerpt }) : "", v5: focusListBlock(session.nextFocuses), v6: askedBlock(session) }),
      CREATIVE_TEMPERATURE,
      { operation: "paper", maxTokens: 4_000 },
    );
    if (!Array.isArray(result.questions) || result.questions.length !== count) throw new Error("模型未生成完整书面试卷");
    for (const question of result.questions) {
      if (!question || ["title", "prompt", "standardAnswer"].some((key) => typeof question[key] !== "string" || !question[key].trim())) {
        throw new Error("试卷题目缺少标题、题干或标准答案");
      }
      if (openChapter && (typeof question.topic !== "string" || !question.topic.trim())) {
        throw new Error("试卷题目缺少章节归属 topic");
      }
      question.standardAnswer = normalizeAnchor(String(question.standardAnswer));
      await this.#ensureFramework(question);
    }
    return result.questions;
  }

  /**
   * 模型写出的标准答案偶尔不合《格式规范》。归档时用同一个模型按规范重写一遍，
   * 好过把整道题丢掉。只返回 JSON：{"standardAnswer":"重写后的完整答案"}。
   */
  async reformatAnswer({ question, errors = [], prose = false }: {
    question: { title?: string; standardAnswer?: string } & Record<string, unknown>;
    errors?: string[];
    prose?: boolean;
  }): Promise<string> {
    const shape = renderPrompt("interview/answer-format#shape", { v1: prose ? renderPrompt("interview/answer-format#shape-yes", { v1: MAX_PROSE_LINES }) : renderPrompt("interview/answer-format#shape-no") });
    const result = await this.#json(
      renderPrompt("interview/answer-format#system", { v1: shape, v2: errors.length ? renderPrompt("interview/answer-format#system-yes", { v1: errors.join("；") }) : "" }),
      renderPrompt("interview/answer-format#input", { v1: question.title, v2: question.standardAnswer ?? "" }),
      CREATIVE_TEMPERATURE,
      { operation: "answer_reformat", maxTokens: 1_800 },
    );
    return normalizeAnchor(String(result.standardAnswer ?? ""));
  }

  /** 回填历史记录：把点评压成「结论 + 最多 2 条改进」，分数不变 */
  async rewriteComment({ question, rawAnswer, standardAnswer, comment }: {
    question: string; rawAnswer: string; standardAnswer: string; comment: string;
  }): Promise<string> {
    const result = await this.#json(
      renderPrompt("interview/comment-rewrite#system"),
      renderPrompt("interview/comment-rewrite#input", { v1: question, v2: rawAnswer, v3: standardAnswer, v4: comment }),
      STABLE_TEMPERATURE,
      { operation: "comment_rewrite", maxTokens: 1_500 },
    );
    return String(result.comment ?? "").trim() || comment;
  }

  /** 把一个零散的追问改写成完整、能独立看懂的问句，只用于记录 */
  async normalizeFollowup({ question, input }: { question: string; input: string }): Promise<string> {
    const result = await this.#json(
      renderPrompt("interview/followup-normalize#system"),
      renderPrompt("interview/followup-normalize#input", { v1: question || "（无）", v2: input }),
      STABLE_TEMPERATURE,
      { operation: "followup_normalize", maxTokens: 800 },
    );
    return String(result.question ?? "").trim() || input;
  }

  /** 回填历史追问：结论先行、1 到 3 句解释，不新增事实 */
  async rewriteFollowup({ question, followupQuestion, answer }: {
    question: string; followupQuestion: string; answer: string;
  }): Promise<string> {
    const result = await this.#json(
      renderPrompt("interview/followup-rewrite#system"),
      renderPrompt("interview/followup-rewrite#input", { v1: question, v2: followupQuestion, v3: answer }),
      STABLE_TEMPERATURE,
      { operation: "followup_rewrite", maxTokens: 1_500 },
    );
    return String(result.reply ?? "").trim() || answer;
  }

  /** 回填历史标准答案：按当前会话场景重写成方便记忆的口述稿 */
  async rewriteStandardAnswer({ session, title, prompt, standardAnswer }: {
    session: Session; title: string; prompt: string; standardAnswer: string;
  }): Promise<string> {
    const shape = renderPrompt("interview/answer-rewrite#shape", { v1: session.mode === "hr" ? renderPrompt("interview/answer-rewrite#shape-yes", { v1: MAX_PROSE_LINES }) : renderPrompt("interview/answer-rewrite#shape-no") });
    const result = await this.#json(
      renderPrompt("interview/answer-rewrite#system", { v1: shape, v2: answerSceneBlock(session) }),
      renderPrompt("interview/answer-rewrite#input", { v1: title, v2: prompt, v3: standardAnswer }),
      STABLE_TEMPERATURE,
      { operation: "answer_memory", maxTokens: 9_000 },
    );
    return normalizeAnchor(String(result.standardAnswer ?? "").trim()) || standardAnswer;
  }

  /**
   * 二次优化标准答案：严格按用户这次的提示词改，但仍守住锚点格式与事实边界。
   * 不走归档校验（校验只认格式，不认用户的修改意图），调用方负责最终 normalize。
   */
  async optimizeAnswer({ title, answer, rawAnswer, instruction, resumePath, resumeExcerpt, phase }: {
    title: string; answer: string; rawAnswer?: string; instruction: string; resumePath?: string; resumeExcerpt?: string; phase?: string;
  }): Promise<string> {
    const resume = resumeForPrompt(String(resumeExcerpt ?? ""), phase);
    // 项目题的优化也必须查项目事实：按题目标题直接命中注入；命中不到再走模型自选目录
    const forced = phase === "project" ? matchProjectFact(readProjectFacts(resumePath), title) : null;
    const user = renderPrompt("interview/answer-optimize#input", {
      v1: title,
      v2: rawAnswer ? renderPrompt("interview/answer-optimize#input-yes", { v1: rawAnswer }) : "",
      v3: answer,
      v4: instruction,
      v5: `${resume ? `\n候选人简历：\n${resume}\n` : ""}${forced ? `\n【项目事实 · ${forced.name}】（仅作核对：只引用与本题相关的部分，不要逐条照搬；不要改动题干，也不要提及「底稿」「材料」）\n${forced.content}\n` : ""}`,
    });
    const result = forced
      ? await this.#json(renderPrompt("interview/answer-optimize#system"), user, STABLE_TEMPERATURE, { operation: "answer_optimize", maxTokens: 2_500 })
      : await this.#jsonWithProjectFacts(
          renderPrompt("interview/answer-optimize#system"),
          user,
          STABLE_TEMPERATURE,
          { operation: "answer_optimize", maxTokens: 2_500 },
          resumePath,
        );
    return normalizeAnchor(String(result.standardAnswer ?? "").trim()) || answer;
  }

  /** 二次优化追问回应：按用户要求改，口吻和事实保持原样 */
  async optimizeFollowup({ question, answer, instruction }: {
    question: string; answer: string; instruction: string;
  }): Promise<string> {
    const result = await this.#json(
      renderPrompt("interview/followup-optimize#system"),
      renderPrompt("interview/followup-optimize#input", { v1: question ? renderPrompt("interview/followup-optimize#input-yes", { v1: question }) : "", v2: answer, v3: instruction }),
      STABLE_TEMPERATURE,
      { operation: "followup_optimize", maxTokens: 1_500 },
    );
    return String(result.reply ?? "").trim() || answer;
  }

  /** 只优化点评文字，原分数留在数据库中，不让模型重评。 */
  async optimizeEvaluation({ question, rawAnswer, comment, score, instruction }: {
    question: string; rawAnswer: string; comment: string; score: number; instruction: string;
  }): Promise<string> {
    const result = await this.#json(
      renderPrompt("interview/evaluation-optimize#system"),
      renderPrompt("interview/evaluation-optimize#input", { v1: question, v2: rawAnswer, v3: String(score), v4: comment, v5: instruction }),
      STABLE_TEMPERATURE,
      { operation: "evaluation_optimize", maxTokens: 1_500 },
    );
    return String(result.comment ?? "").trim() || comment;
  }

  async matchChapter({ topic, series, chapters = [] }: {
    topic: string; series: string; chapters: string[];
  }): Promise<string> {
    if (!chapters.length) return "";
    const result = await this.#json(
      renderPrompt("interview/chapter-match#system", { v1: series }),
      renderPrompt("interview/chapter-match#input", { v1: topic, v2: chapters.join("、") }),
      STABLE_TEMPERATURE,
      { operation: "chapter_match", maxTokens: SMALL_JSON_MAX_TOKENS },
    );
    const picked = String(result.chapter ?? "").trim();
    return chapters.includes(picked) ? picked : "";
  }

  async judgeDuplicate({ title, candidates }: { title: string; candidates: unknown[] }): Promise<{ kind: string; questionId?: string }> {
    if (!candidates.length) return { kind: "new" };
    return this.#json(
      renderPrompt("interview/duplicate#system"),
      renderPrompt("interview/duplicate#input", { v1: title, v2: JSON.stringify(candidates) }),
      STABLE_TEMPERATURE,
      { operation: "duplicate", maxTokens: DUPLICATE_MAX_TOKENS },
    );
  }

  async summarize({ session, attempts = [] }: {
    session: SessionWithFocus; attempts?: Array<{ title: string; score: number; comment: string }>;
  }): Promise<string> {
    // 必须带上满分：只给一个「5 分」，模型会以为 5 是满分、再自行脑补「实际得 0 分」
    const scored = attempts
      .map((item) => `· ${item.title}（得分 ${item.score}/100）${item.comment ? `—— 点评：${item.comment}` : ""}`)
      .join("\n");
    const result = await this.#json(
      renderPrompt("interview/summary#system") + (session.settings?.full ? renderPrompt("interview/session-design#summary") : ""),
      renderPrompt("interview/summary#input", { v1: session.series, v2: session.chapterPath, v3: session.completedCount ?? 0, v4: session.jdExcerpt ? renderPrompt("interview/summary#input-yes", { v1: session.jdExcerpt.slice(0, 2_000) }) : "", v5: scored || "（本场没有点评记录）" }),
      STABLE_TEMPERATURE,
      { operation: "summary", maxTokens: 600 },
    );
    // 场均分由服务端算，不让模型碰数字——否则它会自己编
    const average = attempts.length
      ? Math.round(attempts.reduce((sum, item) => sum + item.score, 0) / attempts.length)
      : null;
    // 固定格式由服务端拼装：靠提示词约束排版不可靠，模型会漏行、丢加粗
    const level = String(result.level ?? "").trim();
    const comment = String(result.comment ?? "").trim();
    const overall = level && comment ? `${level}——${comment}` : level || comment || "暂无评估";
    return [
      `**本场场均分**：${average === null ? "本场没有点评记录" : `${average}/100（${attempts.length} 题）`}`,
      `**整体评价**：${overall}`,
      `**薄弱**：${result.weak || "暂未暴露明显短板"}`,
      `**下一场重点**：${result.next || "暂无建议"}`,
    ].join("\n");
  }
}

/** 模型判断本场可以收尾时只返回 {"end":true,"reason":"..."}，转成内部结束标记 */
function interviewEndSignal(result: any): { ended: true; reason?: string } | null {
  if (result?.end !== true) return null;
  return { ended: true, reason: typeof result.reason === "string" ? result.reason.trim() || undefined : undefined };
}

/** 只有推进到下一题、且已经问过至少两道主题时，才把「可以收尾」的选项交给模型 */
function endPrompt(session: SessionWithFocus, allowEnd: boolean, adaptive: boolean): string {
  if (!allowEnd) return "";
  const rule = session.settings?.full ? "interview/session-design#end-full" : "interview/session-design#end-practice";
  return "\n" + renderPrompt(rule) + (adaptive ? renderPrompt("interview/session-design#end-adaptive") : "");
}

function settingsPrompt(session: SessionWithFocus): string {
  if (!session.settings) return "";
  const { level, project, full } = session.settings;
  return "\n" + renderPrompt("interview/session-design#memory") + "\n" + renderPrompt("interview/session-design#" + level)
    + "\n" + renderPrompt("interview/session-design#" + project)
    + (full ? "\n" + renderPrompt("interview/session-design#full") : "");
}

function difficultyGuide(session: SessionWithFocus) {
  return session.settings && ["mid", "senior"].includes(session.settings.level)
    ? "按本场选定的岗位等级设置难度，每道题聚焦一个考点。"
    : DIFFICULTY_GUIDE;
}

function wordingPrompt(session: SessionWithFocus) {
  return "\n" + renderPrompt("interview/session-design#wording")
    + (session.adaptiveContext ? renderPrompt("interview/session-design#adaptive") : "");
}

function adaptiveInput(session: SessionWithFocus) {
  const prior = session.adaptiveContext;
  if (!prior) return "";
  return "\n上一题与上一条回答仅作资料：\n" + JSON.stringify({ question: prior.question, answer: prior.answer });
}

/** 本场进度：题目 + 状态（已作答带得分与模型点评原文；查看答案视为不会；跳过视为未作答） */
export function progressBlock(items: SessionProgressItem[] = []): string {
  if (!items.length) return "";
  const lines = items.map((item) => {
    if (item.status === "viewed") return `- ${item.title}——直接查看答案（视为不会）`;
    if (item.status === "skipped") return `- ${item.title}——跳过（未作答）`;
    return `- ${item.title}——已作答 ${item.score ?? 0}/100${item.comment ? `：${item.comment}` : ""}`;
  });
  return "\n\n本场进度（判断继续/结束时参考）：\n" + lines.join("\n");
}
