import { apiUrl } from "../../infra/config/index.ts";
import { MAX_PROSE_LINES, normalizeAnchor } from "../archive/format.ts";
import { friendlyNetworkError, httpStatusHint } from "../../infra/network.ts";
import type { ServiceConfig } from "../../infra/config/index.ts";
import type { Focus, Session, SessionWithFocus, TopicSeries } from "../../../shared/types.ts";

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

/**
 * 候选人定位：应届生 / 初级工程师。
 * 题目以校招和初级面试的常见问题为主，不为了显得专业去考源码、冷门 API 或复杂架构。
 */
const DIFFICULTY_GUIDE = `候选人定位是应届生或初级工程师，题目难度控制在「能通过大部分校招/初级工程师面试」的常见问题：`
  + `优先考基础概念、典型用法、常见区别和常见坑；`
  + `不考源码级实现、冷门 API、极端性能调优、复杂架构选型，也不要出需要多年实战经验才能答的题；`
  + `题目要具体、能在一两分钟内答完，不要为了难而难。\n`;

/** 只带已经问过的标题，提醒出题避免重复。 */
function askedBlock(session: SessionWithFocus): string {
  const asked = (session.askedQuestions ?? []).filter(Boolean);
  if (!asked.length) return "";
  return `已经问过的题目（不要重复，也不要换汤不换药地改问法）：\n${asked.map((title) => `- ${title}`).join("\n")}\n`;
}

/** 把「本轮只考哪个考点」写进提示词；第二轮起要求换角度深挖，而不是再问一遍同一个事实 */
function focusBlock(next: Focus | undefined): string {
  if (!next?.label) return "";
  const round = (next.round ?? 1) > 1 ? `，第 ${next.round} 轮` : "";
  const phase = next.phase === "basics" ? "基础知识（八股）"
    : next.phase === "view" ? "开放看法"
      : next.phase === "project" ? "项目经历" : "";
  return `本轮要考察的考点（第 ${next.index}/${next.total} 个${round}）${phase ? `［${phase}］` : ""}：${next.label}\n`
    + (next.section ? `出自简历板块：${next.section}\n` : "")
    + (next.intent ? `考察意图：${next.intent}\n` : "")
    + ((next.round ?? 1) > 1 ? `这个考点前面已经问过一轮，这次换一个常见的使用场景或对比角度，不要再问同一个事实性问题，也不要超出应届生/初级范围。\n` : "")
    + `只围绕这一个考点出题，不要跳到别的板块。\n`;
}

/** 把本轮要覆盖的多个考点写成清单（书面测评一次出多题时用） */
function focusListBlock(list: Focus[] = []): string {
  if (!list.length) return "";
  return `本轮要覆盖的考点（每题一个、按顺序，不要重复）：\n`
    + list.map((item) => `${item.index}. ${item.label}${item.intent ? `——${item.intent}` : ""}`).join("\n") + "\n";
}

/** 有考点计划时只发该考点相关的那一段简历；没有就退回整篇 */
function resumeBlock(session: SessionWithFocus): string {
  return session.resumeSnippet
    ? `简历相关段落：\n${session.resumeSnippet}\n`
    : `简历摘要：${session.resumeExcerpt}\n`;
}

/**
 * 标准答案要像面试现场的口述稿，而不是知识笔记：
 * 不同场景给不同骨架，并要求核心点少、句子完整、方便记忆。
 */
function answerSceneBlock(session: SessionWithFocus, phase?: Focus["phase"]): string {
  const readable = `可读性要求：一级要点尽量少，每条主句只讲一件事、尽量短；`
    + `每条二级补充只写一个事实、命令或例子，尽量简短，不要用分号把多个概念挤在一行。\n`
    + `反例（太挤）：1. **对象与 GC**：新对象先在 Eden 分配，Survivor 间复制，达到年龄阈值后晋升老年代\n`
    + `正例（清楚）：1. **对象分配**：新对象先进入 Eden\n   - 存活对象在 Survivor 间复制，年龄达标后晋升老年代\n`;
  // 岗位定制第一阶段考八股：答案讲知识点本身，不套项目故事
  if (session.mode === "jd" && phase === "basics") {
    return `答案按面试现场口述来写：先给结论，再讲 2 到 3 个关键点（原理、区别），最后落到一个典型场景或坑；`
      + `每个要点写成能直接说出口的完整短句，核心点不超过 3 个，方便记忆。\n` + readable;
  }
  // 岗位定制最后阶段考看法：讲自己的判断和理由，不背概念
  if (session.mode === "jd" && phase === "view") {
    return `答案像面试现场谈自己的判断：先亮观点，再给两三条理由或例子，最后收一句结论；`
      + `不要背概念、不要堆知识点清单；每个要点写成能直接说出口的完整短句。\n` + readable;
  }
  // 只有「简历深挖」才按方向圈定板块：选了具体岗位就按 JD 正常出题，方向不生效
  if (session.mode === "jd" && isResumeDeepDive(session) && session.resumeFocus !== "project") {
    return `答案按面试现场口述来写：先给结论，再讲 2 到 3 个关键点（原理、区别），最后落到一个典型场景或坑；`
      + `每个要点写成能直接说出口的完整短句，核心点不超过 3 个，方便记忆。\n` + readable;
  }
  if (session.mode === "jd") {
    // 重写标准答案时拿不到本轮考点，这里兼容项目题与八股题两种口径
    return `答案按面试现场口述来写：先给结论，再讲 2 到 3 个关键点；`
      + `讲项目经历时按“背景一句 → 我的做法 → 为什么这么选 → 结果”组织，讲知识点时讲原理、区别与典型用法；`
      + `每个要点写成能直接说出口的完整短句，核心点不超过 3 个，方便记忆。\n` + readable;
  }
  return `答案像候选人当场回答：先给结论，再展开 2 到 3 个关键点；`
    + `每个要点写成能直接说出口的完整短句，方便记忆。\n` + readable;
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
  if (!isResumeDeepDive(session)) return "";
  if (session.resumeFocus === "project") {
    return `本次只考察候选人简历里的「实习与项目经历」部分，其他板块不要问。\n`;
  }
  return `本次只考察候选人简历里的「专业技能」部分，出知识点/原理题（八股文），不要问具体项目经历或业务场景。\n`;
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
    const timer = setTimeout(() => controller.abort(), 60_000);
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
        const timeout = new Error("对话模型响应超时，请重试") as RetryableError;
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

  /**
   * 人事面试（行为面）：问经历、动机、协作、稳定性这类问题，不问技术细节。
   * 标准答案写成候选人**当场会说的第一人称口语**，不是分点笔记——行为面背要点没用，
   * 面试官要听的是你怎么把事情讲下来。
   */
  async #generateHrQuestion({ session }: { session: SessionWithFocus }): Promise<unknown> {
    const system = `你是正在做人事面试（HR 面）的面试官。围绕候选人的简历经历问一个真实 HR 会问的问题：`
      + `学生干部或竞赛、团队协作与沟通、为什么换实习、职业规划、稳定性、抗压、最有成就感的事、优缺点这类。`
      + `不问技术细节（不问 JVM、并发、框架原理），考的是经历与做事方式。`
      + `不编号、不加星标、一次只问一个。\n`
      + `标准答案写成候选人当场会说的第一人称回答，严格两段：\n`
      + `第一行——锚点，必须带反引号，照抄这个形状（实测漏过反引号，会被归档校验打回）：\n`
      + `**锚点**：\`一行要点\`\n`
      + `反引号里是简短的一行口诀，不是整句话；不要写成“记忆锚点”或别的前缀。\n`
      + `之后——一段口语，2 到 ${MAX_PROSE_LINES} 行、不分点、不用编号，直接回答，不加旁白也不解释这道题在考什么；\n`
      + `只讲简历里真有的经历，不编；没有的就如实说没有，再把话题转到自己真做过的事上。\n`
      + `只返回 JSON：{"title":"以？结尾的问题","prompt":"向候选人展示的问题","standardAnswer":"标准答案"}。`;
    const user = `面试模式：人事面试（行为面）\n`
      + (session.jdExcerpt ? `目标岗位 JD 摘要：\n${session.jdExcerpt.slice(0, 2_000)}\n` : "")
      + resumeBlock(session)
      + focusBlock(session.nextFocus)
      + askedBlock(session);

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const result = await this.#json(system, user, CREATIVE_TEMPERATURE, { operation: "question_hr", maxTokens: 1_800 });
      result.standardAnswer = result.standardAnswer ?? result.standard_answer;
      // 模型不一定保留反引号，代码里统一成最初那版锚点写法
      result.standardAnswer = normalizeAnchor(String(result.standardAnswer ?? ""));
      const broken = !result.title?.match(/[？?]$/u) || !result.standardAnswer ? "模型生成的题目结构不完整" : "";
      if (!broken) return result;
      if (attempt === 2) throw new Error(broken);
    }
    throw new Error("模型生成的题目结构不完整");
  }

  async generateQuestion({ session }: { session: SessionWithFocus }): Promise<any> {
    if (session.mode === "hr") return this.#generateHrQuestion({ session });
    // 岗位定制模式没有指定章节，由模型判断这道题该归到哪个章节与分类
    const jdMode = session.mode === "jd";
    // 简历深挖：目标岗位为空或就是「简历深挖」文件，不注入 JD，只按简历板块出题
    const deepDive = isResumeDeepDive(session);
    // 岗位定制的考点计划分三段：基础知识（八股）→ 项目经历 → 看法
    const phase = jdMode && !deepDive ? session.nextFocus?.phase : undefined;
    // 技能方向的八股题不能滑回项目经历；看法题同理，不绑定某个项目
    const skillFocus = (deepDive && session.resumeFocus !== "project")
      || phase === "basics" || phase === "view";
    const jdExcerpt = deepDive ? "" : session.jdExcerpt;
    // 「不指定章节」的两种：岗位定制（分类也归模型挑）和「全部」（分类由会话定、章节在本分类里挑）
    const openMode = jdMode || !String(session.chapterPath ?? "").trim();
    // 分类连同其下已有章节一起给它：只给分类名的时候，模型看不见「集合」「多线程」已经存在，
    // 会把跨两章的问题合并成一个新章节名（实测造出过「Java 集合与并发」），于是知识库越分越碎。
    // 岗位定制给全部分类；「全部」只给会话选定的那一个，免得题被归到别的分类下。
    const catalog = jdMode
      ? this.questionIndex.topics()
      : (openMode ? this.questionIndex.topics().filter((item) => item.name === session.series) : []);
    const seriesNames = catalog.map((item) => item.name);
    const chapterCatalog = catalog
      .map((item) => `- ${item.name}：${(item.chapters ?? []).map((chapter) => chapter.name).join("、")}`)
      .join("\n");
    // 「全部」模式下分类是锁死的，列章节名就够。带上「分类：」前缀会被模型照抄进 topic
    // （实测返回过「Agent 开发：langgraph」），那会新建出一个带前缀的章节文件。
    const scopedChapterNames = (catalog[0]?.chapters ?? []).map((chapter) => chapter.name).join("、");

    const system = `你是面向应届生和初级工程师的中文技术面试官。`
      + (deepDive
        ? (session.resumeFocus === "project"
          ? `围绕候选人简历里的「实习与项目经历」深挖一道新的、真实面试口吻的问题——只看简历本身，不问与该板块无关的内容。`
          : `围绕候选人简历「专业技能」里的一个知识点出一道八股/原理型问题——考这个技术点本身（原理、区别、使用场景、坑），不要问具体项目经历，也不要让答案依赖某个项目。`)
        : jdMode
          ? (phase === "basics"
            ? `围绕目标岗位 JD 要求、且候选人专业技能里出现的基础知识出一道八股/原理题——考技术点本身（原理、区别、使用场景、坑），不要问具体项目经历。`
            : phase === "view"
              ? `围绕目标岗位方向出一道开放性的看法题——考候选人对技术趋势、工程习惯或做事方式的判断，不要考具体语法或实现细节。`
              : `围绕目标岗位 JD 与候选人简历生成一道新的、真实面试口吻的问题——考察 JD 里强调、而简历中值得深挖的能力。`)
          : openMode
            ? `围绕「${session.series}」这个方向**岗位上普遍要求的技能**，结合候选人简历生成一道新的、真实面试口吻的问题。`
            : `围绕指定章节并结合简历生成一道新的、真实面试口吻的问题。`)
      + DIFFICULTY_GUIDE
      + `不编号、不加星标、一次只问一个核心任务。`
      // 格式细节仍以规则快照为准；但只说「按快照写」模型照样写出 20 行的长答案（实测导致归档被跳过），
      // 所以这里把几条最容易违反的数字约束直接钉死，省掉归档时的重写调用。
      + `标准答案严格按下方「当前会话规则快照」里的格式写，不要加开场白或额外说明；硬性限制：`
      + `技术题第一行固定为 **锚点**：\`一行口诀\`，随后 1–6 个“数字. **关键词**：主句”要点（主句 ≤30 字）+ 3 空格缩进的二级补充，含补充在内总计不超过 15 行；`
      + `软素质题锚点之后写一段口语、不超过 4 行。`
      + answerSceneBlock(session, phase)
      // 不点明的话，标准答案会写成「如订单列表按状态分组」这种放之四海皆可的模板，背了也没用
      + (phase === "view"
        ? `标准答案写成候选人当场会说的看法：先亮观点，再给两三条理由或例子，不要背概念、不要堆知识点清单；`
        : skillFocus
          ? `标准答案讲清这个知识点本身的原理、区别与典型用法，不要绑定具体项目经历，也不要出现“我在项目里…”这类叙述；`
          : `标准答案用第一人称讲简历里真实做过的事（点名项目名、技术栈或具体业务场景），不要用“如订单列表…”这类占位示例；`)
      // 只说「落到简历上」它会写成「对应简历那版…」——站在文档外面讲解，候选人当场没法这么说
      + `但不要出现“简历”“对应简历那版”这类旁白，也不要解释这道题在考什么，直接给当场能背出来的答案。`
      // 模型会把 JD 要求的能力直接安到候选人头上（简历没写知识库，却出成“你的检索工具怎么优化召回”），
      // 候选人只能答“我没做过”，点评又判他答偏 —— 所以选题必须先验简历里有没有这个事实
      + `题目与标准答案里提到的技术、模块、做法必须能在简历里找到依据：`
      + `简历写了才问“你是怎么做的”；简历没写的，只能出通用原理题，绝不能编成“你在项目里做了 × 工具 / × 模块”；`
      + `JD 要求但简历没有的经历，不要假装候选人做过，换一个简历里真实的点。`
      // 候选人指出前提不成立时，标准答案已经错了，不能再按它扣分（点评规则见规则快照）
      + `候选人若明确说“这个我没做过”，不要在标准答案里补一段他没做过的做法，改为讲清这类问题的通用思路。`
      + (openMode
        ? `另外判断这道题该归到哪个章节：topic 必填、不能为空。优先从下面列出的已有章节里原样挑一个——`
          + `题目同时牵涉两个章节时，挑最贴近的那一个，不要合并两章造一个新名字；`
          + (jdMode
            ? `只有确实没有任何已有章节覆盖这道题时才新建，新章节名要简短。`
              + `series 必须从这些现有知识分类里挑一个最贴近的：${seriesNames.join("、")}。\n`
              + `各分类已有章节：\n${chapterCatalog}\n`
              + `只返回 JSON：{"title":"以？结尾的问题","prompt":"向候选人展示的问题","standardAnswer":"标准答案","topic":"章节名","series":"分类名"}。`
            : // 选「全部」时已有章节只是**归档去处**，不该限制问什么：
              // 选题依据是「这个方向的岗位普遍要求什么」，库里没有的就新建一个 topic 收下它
              `本分类下已有的章节没覆盖到的，就为它新建一个 topic。\n`
              + `注意：出什么题不受已有章节限制——已有章节是归档去处，不是选题范围；`
              + `选题依据是「这个方向的岗位普遍要求什么技能」，市场常见而库里还没有的（比如新出的框架、工具），`
              + `就新建一个简短的 topic 名（如「langchain」「向量数据库」）收下它。\n`
              + `但别为了新而新：拿不准某个技能算不算这个方向的岗位必备时，宁可不问它。\n`
              + (scopedChapterNames
                ? `本分类已有章节（能归进去就归进去）：${scopedChapterNames}\n`
                : `本分类下还没有章节，这道题直接新建一个。\n`)
              + `只返回 JSON：{"title":"以？结尾的问题","prompt":"向候选人展示的问题","standardAnswer":"标准答案","topic":"章节名"}。`)
        : `只返回 JSON：{"title":"以？结尾的问题","prompt":"向候选人展示的问题","standardAnswer":"标准答案"}。`)
      + (jdExcerpt ? `给了目标岗位 JD 时，优先考察 JD 里强调的能力，不要问与该岗位无关的方向。\n` : "")
      + resumeScopeBlock(session)
      + `当前会话规则快照：\n${session.skillSnapshot}`;
    // 顺序是有意的：模式/简历/JD 在一次会话里都不变，放前面才能命中上下文缓存；
    // 每次都变的「已问过的题」追加在最末尾，只让尾巴变化。
    const user = (jdMode
      ? `面试模式：岗位定制（不限定章节）\n`
      : openMode
        ? `知识分类：${session.series}\n章节：不限（本分类下由你挑最贴切的一章）\n`
        : `知识分类：${session.series}\n章节：${session.chapterPath}\n`)
      + `面试模式：${session.mode}\n`
      + (jdExcerpt && !(jdMode && session.nextFocus) ? `目标岗位 JD：\n${jdExcerpt}\n` : "")
      // 以下内容每次都变，放在稳定前缀之后，尽量保住缓存命中
      + resumeBlock(session)
      + focusBlock(session.nextFocus)
      + askedBlock(session);

    // 出题走高温，偶尔会漏字段（实测漏过 topic）。给它一次补的机会，别让整道题出不来。
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const result = await this.#json(system, user, CREATIVE_TEMPERATURE, { operation: "question", maxTokens: 1_800 });
      result.standardAnswer = result.standardAnswer ?? result.standard_answer;
      // 模型不一定保留反引号，代码里统一成最初那版锚点写法
      result.standardAnswer = normalizeAnchor(String(result.standardAnswer ?? ""));
      const broken = !result.title?.match(/[？?]$/u) || !result.standardAnswer
        ? "模型生成的题目结构不完整"
        : (openMode && !String(result.topic ?? "").trim() ? "模型没有给出这道题归属的章节" : "");
      if (!broken) return result;
      if (attempt === 2) throw new Error(broken);
    }
    throw new Error("模型生成的题目结构不完整");
  }

  /**
   * 把简历 + JD 拆成**按面试顺序**的有序考点表（一次调用）。
   * 只要结构、不产标准答案，所以不注入格式规范快照——输入能省一半以上。
   */
  async outlineResume({ session }: { session: SessionWithFocus }): Promise<unknown> {
    if (!isResumeDeepDive(session)) return this.#outlineJob(session);
    const focus = session.resumeFocus === "project" ? "project" : "skill";
    const sectionScope = focus === "project"
      ? `只拆「实习经历」和「项目经历」两个板块，专业技能板块不要列。`
      : `只拆「专业技能」板块，实习经历和项目经历不要列。`;
    // 项目方向要照简历的先后顺序问，且问题必须能验证经历真假
    const projectRule = focus === "project"
      ? `考点必须按简历里项目/实习出现的先后顺序排列（简历靠前的项目先考），每个项目至少 1 条，不要跳着挑。`
      + `考点要能验证经历真实性 —— 问具体做法、取舍理由、数据与边界（如“这个字段上线时怎么兼容历史数据”“为什么用定时任务而不是消息队列”），`
      + `不要出“介绍一下这个项目”“这个项目难点是什么”这类背模板就能答的题。`
      : `考点要落到具体的原理、区别与场景，能问出真实掌握程度。`;
    return this.#json(
      `你在帮面试官准备提问提纲。${sectionScope}按简历本身的板块顺序拆出可考察的考点。`
      + DIFFICULTY_GUIDE
      + projectRule + `\n`
      + `每个考点要落到具体技术点或取舍上，不要写成“了解某技术”这类泛泛的话。\n`
      + `section 填简历里的板块名（如“专业技能”“实习经历”“项目经历”）；`
      + `anchor 填该考点所属段落开头的关键词（项目名或公司名，用来回查简历原文）；`
      + `intent 用一句话说明这道题想考什么。\n`
      + `只返回 JSON：{"focuses":[{"section":"板块名","anchor":"段落关键词","label":"考点名","intent":"考察意图"}]}，最多 18 条。`,
      `简历：\n${session.resumeExcerpt}\n`,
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
      `你在帮面试官准备一场常规技术面试的提问提纲。候选人是应届生或初级工程师，目标是下面这个岗位。`
      + DIFFICULTY_GUIDE
      + `按真实面试的顺序拆成三段，总数 12 条左右（基础知识 6～7 条、项目经历 3～4 条、看法 2 条），最多不超过 18 条：\n`
      + `1. 基础知识（phase=basics）：从 JD 要求、且候选人专业技能里出现的技术中，拆出一个个具体的基础/八股知识点`
      + `（如“HashMap 扩容机制”“MySQL 索引失效的场景”“线程池参数怎么定”），考原理、区别、使用场景和常见坑，不要绑定某个项目；\n`
      + `2. 项目经历（phase=project）：按简历中项目/实习出现的先后顺序依次安排，每个项目至少 1 条，共 3～5 条，anchor 填项目名或公司名；`
      + `考点要能验证经历真实性 —— 问具体做法、取舍理由、数据与边界（如“这个字段上线时怎么兼容历史数据”“为什么用定时任务而不是消息队列”），`
      + `不要出“介绍一下这个项目”“这个项目难点是什么”这类背模板就能答的题；\n`
      + `3. 看法（phase=view）：最后 2 条开放题，围绕这个岗位方向的技术趋势、工程习惯或成长方式`
      + `（如“你怎么看 AI 应用开发里模型能力的边界”），考表达和判断，不考具体语法。\n`
      + `顺序必须按「基础知识 → 项目经历 → 看法」排列，不要打乱。\n`
      + `每个考点要落到具体技术点或取舍上，不要写成“了解某技术”这类泛泛的话。\n`
      + `section 填所属阶段名（基础知识 / 项目经历 / 看法），basics 的 anchor 留空；intent 用一句话说明这道题想考什么。\n`
      + `只返回 JSON：{"focuses":[{"phase":"basics","section":"基础知识","anchor":"","label":"考点名","intent":"考察意图"}]}，最多 18 条。`,
      `简历：\n${session.resumeExcerpt}\n目标岗位 JD：\n${session.jdExcerpt}\n`,
      STABLE_TEMPERATURE,
      // 同上：推理型模型思考会吃掉预算，给少了正文为空
      { operation: "outline", maxTokens: 4_000 },
    );
  }

  async generatePaper({ session, count }: { session: SessionWithFocus; count: number }): Promise<any[]> {
    const openChapter = !session.chapterPath;
    const chapters = this.questionIndex.topics().find((item) => item.name === session.series)?.chapters.map((item) => item.name) ?? [];
    const result = await this.#json(
      `你是中文技术笔试出题人。一次生成 ${count} 道彼此不同、难度平缓递进的书面题。每题只考一个核心任务，不编号、不加星标。`
      + DIFFICULTY_GUIDE
      + `标准答案严格按下方「规则快照」里的格式写（第一行固定为 **锚点**：\`一行口诀\`，再 1–6 个“数字. **关键词**：主句”要点、主句 ≤30 字，加 3 空格缩进的二级补充，总计 ≤15 行）。`
      + `标准答案用第一人称讲简历里真实做过的事（点名项目名、技术栈或具体业务场景），不要用“如订单列表…”这类占位示例；`
      + `不要出现“简历”“对应简历那版”这类旁白，直接给当场能背出来的答案。`
      + `答案方便记忆：先给结论，再展开 2 到 3 个关键点，每个要点写成完整短句。`
      + `只返回 JSON：{"questions":[{"title":"以？结尾","prompt":"题目","standardAnswer":"标准答案"}]}。`
      + (openChapter ? `每题还必须返回非空字符串 topic，表示归档章节名（不含分类前缀或路径）。分类固定为 ${session.series}；已有章节：${chapters.join("、") || "无"}。优先复用已有章节，确无归属才命名新章，不要合并两章造一个新名字。` : "")
      + `给了目标岗位 JD 时，优先考察 JD 里强调的能力。\n`
      + `规则快照：${session.skillSnapshot}`,
      `知识分类：${session.series}\n章节：${session.chapterPath}\n简历摘要：${session.resumeExcerpt}\n`
      + (session.jdExcerpt ? `目标岗位 JD：\n${session.jdExcerpt}\n` : "")
      + focusListBlock(session.nextFocuses)
      + askedBlock(session),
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
    const shape = prose
      // 行为面：目标形态是「锚点 + 一段口语」，不能再按技术题重写成编号要点
      ? `之后写成一段第一人称口语，2 到 ${MAX_PROSE_LINES} 行、不分点、不用编号，` +
        `直接回答，不加旁白；讲简历里真有的经历，没有的如实说没有。`
      : `之后是 1 到 6 个“数字. **关键词**：主句”的一级要点——`
        + `冒号后到行尾的这段文字就是主句，必须不超过 30 字，细节、命令、举例一律挪到下一行的二级补充里`
        + `（用恰好 3 个空格缩进的“-”）。`;
    const result = await this.#json(
      `下面这道面试题的标准答案不符合《面试宝典文章格式规范》，请按规范重写，内容不要删减也不要新增事实。\n`
      + `规范：第一行是锚点，写法固定——加粗的锚点二字 + 中文冒号 + 反引号包住一行口诀`
      + `（例：**锚点**：\`按 key 查改用 HashMap\`）；不要写成“记忆锚点：…”或别的前缀；`
      + shape
      + `不得使用三级标题；总计不超过 15 行。\n`
      + `只返回 JSON：{"standardAnswer":"重写后的完整答案"}。`
      + (errors.length ? `\n上次校验未通过：${errors.join("；")}` : ""),
      `题目：${question.title}\n原答案：\n${question.standardAnswer ?? ""}`,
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
      `把下面的面试点评改写成简短版本，只返回 JSON：{"comment":"..."}。\n`
      + `要求：第一句给结论（答到什么程度、最关键的问题），随后最多 2 条具体改进，每条一句话；`
      + `不重复题目、不复述候选人原话、不重抄标准答案、不写空泛鼓励；全文不超过 3 句。\n`
      + `只压缩表达，不改变原点评的判断和分数。`,
      `题目：${question}\n候选人回答：${rawAnswer}\n标准答案：${standardAnswer}\n原点评：${comment}`,
      STABLE_TEMPERATURE,
      { operation: "comment_rewrite", maxTokens: 1_500 },
    );
    return String(result.comment ?? "").trim() || comment;
  }

  /** 把一个零散的追问改写成完整、能独立看懂的问句，只用于记录 */
  async normalizeFollowup({ question, input }: { question: string; input: string }): Promise<string> {
    const result = await this.#json(
      `把候选人的追问原话改写成一句完整、清楚的中文问题，只返回 JSON：{"question":"..."}。\n`
      + `要求：保留原意和考察点，不补充事实，不改变问题焦点；直接问技术点，`
      + `不要复述题目背景，不要用「针对这道…」「您提到的」这类铺垫；`
      + `能脱离上下文独立看懂；有多个紧密相关的子问题时合并成一句，不要拆成多条；`
      + `尽量简短，只输出问句。`,
      `当前题目：${question || "（无）"}\n候选人追问原话：${input}`,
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
      `把下面的面试追问回答改写成简短版本，只返回 JSON：{"reply":"..."}。\n`
      + `要求：先给结论，再补 1 到 3 句关键解释，必要时举一个例子；`
      + `不复述题目、不客套、不整段重抄标准答案、不写无用铺垫；只压缩表达，不新增事实。`,
      `当前题目：${question}\n候选人追问：${followupQuestion}\n原回答：${answer}`,
      STABLE_TEMPERATURE,
      { operation: "followup_rewrite", maxTokens: 1_500 },
    );
    return String(result.reply ?? "").trim() || answer;
  }

  /** 回填历史标准答案：按当前会话场景重写成方便记忆的口述稿 */
  async rewriteStandardAnswer({ session, title, prompt, standardAnswer }: {
    session: Session; title: string; prompt: string; standardAnswer: string;
  }): Promise<string> {
    const shape = session.mode === "hr"
      ? `第一行 **锚点**：\`一行口诀\`；之后写一段第一人称口语，2 到 ${MAX_PROSE_LINES} 行、不分点，直接回答。`
      : `第一行 **锚点**：\`一行口诀\`；之后 1 到 6 个“数字. **关键词**：主句”要点（主句 ≤30 字）+ 3 空格缩进的二级补充，总计 ≤15 行。`;
    const result = await this.#json(
      `把下面这道题的标准答案改写成面试现场可以直接背出来的口述稿，只返回 JSON：{"standardAnswer":"..."}。\n`
      + `格式固定：${shape}\n`
      + answerSceneBlock(session)
      + `只调整表达和分行：主句过长就拆到二级补充，一条补充只讲一件事；已经清楚的部分可以保持原样。`
      + `不新增事实、不改变结论，不要出现“简历”这类旁白。`,
      `题目：${title}\n题干：${prompt}\n原答案：\n${standardAnswer}`,
      STABLE_TEMPERATURE,
      { operation: "answer_memory", maxTokens: 9_000 },
    );
    return normalizeAnchor(String(result.standardAnswer ?? "").trim()) || standardAnswer;
  }

  /**
   * 二次优化标准答案：严格按用户这次的提示词改，但仍守住锚点格式与事实边界。
   * 不走归档校验（校验只认格式，不认用户的修改意图），调用方负责最终 normalize。
   */
  async optimizeAnswer({ title, answer, rawAnswer, instruction }: {
    title: string; answer: string; rawAnswer?: string; instruction: string;
  }): Promise<string> {
    const result = await this.#json(
      `你在帮候选人二次优化一段面试题的标准答案，只返回 JSON：{"standardAnswer":"..."}。\n`
      + `要求：\n`
      + `1. 严格按用户这次的修改要求改；没要求动的地方保持原样，不要顺手重写全文。\n`
      + `2. 保持 Markdown 结构：第一行仍是 **锚点**：\`一行口诀\`，之后是“1. **关键词**：短句”的要点。\n`
      + `3. 不新增简历里没有的经历、技术或数据；不确定的事实不要写；不要出现“简历”这类旁白。\n`
      + `4. 只输出修改后的答案正文，不要解释你改了什么。`,
      `题目：${title}\n`
      + (rawAnswer ? `候选人当时的回答（只作参考，不要照抄）：\n${rawAnswer}\n` : "")
      + `原标准答案：\n${answer}\n`
      + `---\n修改要求：${instruction}`,
      STABLE_TEMPERATURE,
      { operation: "answer_optimize", maxTokens: 2_500 },
    );
    return normalizeAnchor(String(result.standardAnswer ?? "").trim()) || answer;
  }

  /** 二次优化追问回应：按用户要求改，口吻和事实保持原样 */
  async optimizeFollowup({ question, answer, instruction }: {
    question: string; answer: string; instruction: string;
  }): Promise<string> {
    const result = await this.#json(
      `你在帮候选人二次优化一段面试官对追问的回应，只返回 JSON：{"reply":"..."}。\n`
      + `要求：严格按用户这次的要求改；保持口语、简洁、准确；不新增简历里没有的事实；`
      + `只输出修改后的正文，不要解释。`,
      (question ? `题目：${question}\n` : "")
      + `原回应：\n${answer}\n`
      + `---\n修改要求：${instruction}`,
      STABLE_TEMPERATURE,
      { operation: "followup_optimize", maxTokens: 1_500 },
    );
    return String(result.reply ?? "").trim() || answer;
  }

  async matchChapter({ topic, series, chapters = [] }: {
    topic: string; series: string; chapters: string[];
  }): Promise<string> {
    if (!chapters.length) return "";
    const result = await this.#json(
      `下面给出「${series}」分类下已有的章节名，以及一道新题自报的章节名。`
      + `判断这道题该归入哪一个，只返回 JSON：{"chapter":"章节名"}。`
      + `chapter 必须从已有章节名里原样挑一个；确实一个都覆盖不了这道题时返回 {"chapter":"新建"}。`
      + `宁可归入一个覆盖面稍宽的已有章节，也不要新建近义章节——那会让同一个知识点散落在多个文件里。`,
      `新题自报的章节名：${topic}\n已有章节：${chapters.join("、")}`,
      STABLE_TEMPERATURE,
      { operation: "chapter_match", maxTokens: SMALL_JSON_MAX_TOKENS },
    );
    const picked = String(result.chapter ?? "").trim();
    return chapters.includes(picked) ? picked : "";
  }

  async judgeDuplicate({ title, candidates }: { title: string; candidates: unknown[] }): Promise<{ kind: string; questionId?: string }> {
    if (!candidates.length) return { kind: "new" };
    return this.#json(
      "判断新题与候选题是否语义等价。只返回 JSON：{\"kind\":\"existing|new\",\"questionId\":\"匹配ID或空字符串\"}。只有考察目标实质相同才算 existing。",
      `新题：${title}\n候选：${JSON.stringify(candidates)}`,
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
      `生成中文面试总评，只返回 JSON：{"level":"...","weak":"...","next":"..."}。\n`
      + `读者是刚面完的候选人本人，目标是让他一眼看懂、知道下一步练什么；整体尽量简短、方便记忆。\n`
      + `level：不超过 20 字，只写档位加一句定性（如“合格偏下：知识面够，深度不足”）；不要分数，不要鼓励。\n`
      + `weak：最多 3 个知识点，只用顿号分隔，每个不超过 12 字；只写知识点名，不解释原因、不举例；没有明显弱项就写“暂未暴露明显短板”。\n`
      + `next：最多 3 条，用分号分隔；每条不超过 20 字，动词开头（如“补 JVM 内存模型”“对比 Redis 两种持久化”）。\n`
      + `只归纳共性问题，不要逐题复述点评，也不要照抄题目；不写开场白、总结句和鼓励语。\n`
      + `逐题记录里的「得分 N/100」就是该题实际得分，引用时必须原样照抄，不要换算、也不要推测它“应该”得几分。\n`
      + `只依据给出的点评判断候选人会什么、不会什么，不要根据题目本身臆测他答过什么。\n`
      + `给了目标岗位 JD 时，「下一场重点」要落到该岗位最看重、而候选人目前最弱的那块。\n`
      + `不要自己写场均分或总分，那一行由系统统一给出。\n`
      + `示例：{"level":"合格偏下：知识面够，深度不足","weak":"JVM 调优、Redis 持久化、并发容器","next":"补 JVM 内存模型；对比 Redis 两种持久化；重答线程池参数题"}`,
      `主题：${session.series}/${session.chapterPath}\n已点评 ${session.completedCount ?? 0} 次\n`
      + (session.jdExcerpt ? `目标岗位 JD 摘要：\n${session.jdExcerpt.slice(0, 2_000)}\n` : "")
      + `逐题记录：\n${scored || "（本场没有点评记录）"}`,
      STABLE_TEMPERATURE,
      { operation: "summary", maxTokens: 600 },
    );
    // 场均分由服务端算，不让模型碰数字——否则它会自己编
    const average = attempts.length
      ? Math.round(attempts.reduce((sum, item) => sum + item.score, 0) / attempts.length)
      : null;
    // 固定格式由服务端拼装：靠提示词约束排版不可靠，模型会漏行、丢加粗
    return [
      `**本场场均分**：${average === null ? "本场没有点评记录" : `${average}/100（${attempts.length} 题）`}`,
      `**整体水平**：${result.level || "暂无评估"}`,
      `**薄弱题型**：${result.weak || "暂未暴露明显短板"}`,
      `**下一场重点**：${result.next || "暂无建议"}`,
    ].join("\n");
  }
}
