import { createHash } from "node:crypto";

import { normalizeTitle } from "../question/text.ts";

/**
 * 题块末尾那行 `→ [回答历史](...)`。
 *
 * 取值和删除用两个模式：带 `g` 的 `String.match` 返回的是**整段匹配的数组**，
 * `[1]` 拿到的是第二条匹配而不是第一个分组 —— 之前共用一个 `g` 版正则，
 * 结果 historyUrl 恒为空，复习页和归档都拿不到回答历史链接。
 */
const HISTORY_LINK_SOURCE = String.raw`^→\s*\[回答历史\]\(([^)]+)\)\s*$`;
const HISTORY_LINK = new RegExp(HISTORY_LINK_SOURCE, "mu");
const HISTORY_LINK_ALL = new RegExp(HISTORY_LINK_SOURCE, "gmu");

/** 一级要点主句的字数上限，按「汉字当量」计。 */
export const MAX_MAIN_UNITS = 30;

/** 记忆锚点行：全库统一写法，加粗「锚点」+ 中文冒号 + 反引号包裹的一行口诀 */
export const ANCHOR_LINE = /^\*\*锚点\*\*：`[^`]+`$/u;

/**
 * 锚点行统一成「加粗锚点 + 中文冒号 + 反引号包住一行口诀」。
 *
 * 模型常把反引号当成可选的排版丢掉（实测近期一批生成的锚点都漏了），
 * 到了归档校验又会被打回重写；与其靠提示词自觉，不如在代码里补回来。
 * 只动第一行、只认「锚点：…」形状，原文没有锚点的答案原样返回。
 */
export function normalizeAnchor(answer: string): string {
  const text = String(answer ?? "");
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  const index = lines.findIndex((line) => line.trim());
  if (index < 0) return text;
  const matched = lines[index].trim().match(/^(?:\*\*)?(?:记忆)?锚点(?:\*\*)?\s*[：:]\s*(.+)$/u);
  if (!matched) return text;
  const phrase = matched[1].trim().replace(/`/gu, "").trim();
  if (!phrase) return text;
  lines[index] = `**锚点**：\`${phrase}\``;
  return lines.join("\n");
}

/**
 * 视觉宽度当量：非 ASCII（汉字、全角标点、箭头等）算 1，ASCII 算 0.5，空格与反引号不计。
 * 不能直接用 String.length——那会把 retry_count 这类标识符按每个字母 1 字算，
 * 视觉上 12 个汉字宽的东西被记成 24 字，技术题的主句会被大面积误判。
 */
export function widthUnits(text: string): number {
  let units = 0;
  for (const char of String(text)) {
    if (char === "`" || /\s/u.test(char)) continue;
    units += (char.codePointAt(0) ?? 0) < 0x7f ? 0.5 : 1;
  }
  return units;
}

/** 一级要点的「主句」＝ 第一个冒号之后到行尾（与《格式规范》口径一致） */
function mainClause(line: string): string {
  return line.split(/[：:]/u).slice(1).join(":").trim();
}

const isBalancedCode = (text: string): boolean => ((text.match(/`/g) ?? []).length % 2 === 0);

/**
 * 在宽度上限内找最靠后的「安全断点」：优先标点、其次空格，最后才硬切；
 * 并要求行内代码的反引号成对，免得把 `jstat -gcutil` 切成两半。
 */
function safeCut(text: string, limit: number): number {
  const punctuations: number[] = [];
  const spaces: number[] = [];
  let units = 0;
  let hardEnd = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char !== "`" && !/\s/u.test(char)) {
      const cost = (char.codePointAt(0) ?? 0) < 0x7f ? 0.5 : 1;
      if (units + cost > limit) break;
      units += cost;
    }
    hardEnd = index + 1;
    if (/[；。，、！？;,.!?]/u.test(char)) punctuations.push(index + 1);
    else if (/\s/u.test(char)) spaces.push(index + 1);
  }
  const lastFitting = (cuts: number[]): number => [...cuts].reverse().find((cut) => isBalancedCode(text.slice(0, cut))) ?? 0;
  return lastFitting(punctuations) || lastFitting(spaces) || (() => {
    for (let cut = hardEnd; cut > 0; cut -= 1) if (isBalancedCode(text.slice(0, cut))) return cut;
    return 0;
  })();
}

/**
 * 兜底：把超长的一级要点拆成「主句 + 3 空格缩进的二级补充」。
 * 校验和模型重写都救不回来时用它，保证内容进得去知识库、事实一条不丢。
 */
export function splitLongBullets(answer: string, limit: number = MAX_MAIN_UNITS): string {
  const out = [];
  for (const line of String(answer).trim().split(/\r?\n/)) {
    if (!/^\d+\.\s+\*\*[^*]+\*\*/u.test(line)) { out.push(line); continue; }
    const colonAt = line.search(/[：:]/u);
    const main = mainClause(line);
    if (colonAt < 0 || widthUnits(main) <= limit) { out.push(line); continue; }
    const cut = safeCut(main, limit);
    if (!cut) { out.push(line); continue; }
    // 主句留在第一级，被切下来的部分降为二级补充。
    // 若断在顿号处，把主句末尾那个顿号丢掉——句子被拆开了，留着它反而像被截断。
    const head = main.slice(0, cut).trim().replace(/、$/u, "");
    out.push(`${line.slice(0, colonAt + 1)}${head}`);
    out.push(`   - ${main.slice(cut).trim()}`);
  }
  return out.join("\n");
}

/**
 * 兜底（超行专用）：从后往前删二级补充行，直到答案不超过 maxLines 行。
 * 「超过 15 行」不能用 splitLongBullets 救——拆分只会让行数更多；
 * 二级要点是补充性质，删掉后一级要点一条不少，是丢内容最少的确定性收缩。
 * 二级行全部删完仍超限（说明一级要点本身就太多）时原样返回，交给模型重写。
 */
export function dropSubBullets(answer: string, maxLines: number = 15): string {
  const lines = String(answer).trim().split(/\r?\n/);
  const counted = (line: string) => line.trim() && line.trim() !== "---";
  const count = lines.filter(counted).length;
  if (count <= maxLines) return answer;
  const subIndexes = lines
    .map((line, index) => (/^ {3}-\s/u.test(line) ? index : -1))
    .filter((index) => index >= 0);
  const drop = new Set<number>();
  let remaining = count;
  for (let i = subIndexes.length - 1; i >= 0 && remaining > maxLines; i -= 1) {
    drop.add(subIndexes[i]);
    remaining -= 1;
  }
  if (remaining > maxLines) return answer;
  return lines.filter((_, index) => !drop.has(index)).join("\n");
}

export function slugify(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/[\u0300-\u036F]/g, "")
    .replace(/[\u0000-\u001f]/g, "")
    .replace(/[\s~`!@#$%^&*()\-_+=[\]{}|\\;:"'“”‘’<>,.?/]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/^(\d)/, "_$1")
    .toLowerCase()
    ;
}

export function parseQuestions(markdown: string, sourcePath: string) {
  const headings = [...markdown.matchAll(/^##\s+(.+?[？?])\s*$/gmu)];
  return headings.map((match, index) => {
    const end = headings[index + 1]?.index ?? markdown.length;
    const section = markdown.slice(match.index + match[0].length, end).trim();
    const link = section.match(HISTORY_LINK)?.[1] ?? null;
    const answer = section
      .replace(HISTORY_LINK_ALL, "")
      .replace(/^---\s*$/gm, "")
      .trim();
    const title = match[1].trim();
    return {
      id: createHash("sha256").update(`${sourcePath}\0${normalizeTitle(title)}`).digest("hex").slice(0, 24),
      title,
      normalizedTitle: normalizeTitle(title),
      answer,
      answerExcerpt: answer.slice(0, 180),
      historyUrl: link,
      sourcePath,
    };
  });
}

/** 行为面（HR / 软素质）答案的行数上限：锚点之后就是一段口语，不该长篇分点 */
export const MAX_PROSE_LINES = 4;

/**
 * @param block 完整题块
 * @param prose 行为面形态：第一行锚点之后写成一段第一人称口语，不要求编号要点。
 *              技术题仍走「1~6 个编号加粗要点」的卡片结构。
 * @param allowStar 允许标题带 ⭐。⭐ 只能由人手动标注表示真题，所以模型新出的题一律不许带；
 *                  但重写/补录一道已经标了 ⭐ 的题时得放行，否则那道题永远改不动。
 */
export function validateQuestionBlock(block: string, { prose = false, allowStar = false }: { prose?: boolean; allowStar?: boolean } = {}): string[] {
  const errors = [];
  const lines = block.trim().split(/\r?\n/);
  const title = lines[0] ?? "";
  if (!/^##\s+[^#].*[？?]$/u.test(title)) errors.push("题目必须使用 H2 且以问号结尾");
  if (/^##\s+(?:Q\s*)?\d+(?:[.、]|[）)])/iu.test(title)) errors.push("题目不能编号");
  if (!allowStar && /⭐/u.test(title)) errors.push("题目不能自动添加星标");
  if (/[`#|]/u.test(title.slice(3))) errors.push("题目不能包含反引号、# 或竖线");
  if (/^#{3,}\s/m.test(block)) errors.push("答案只允许两级结构，不能使用三级标题");

  // 回答历史链接放在答案之后（全库现有写法都是这样）。
  // 答案区间 = 题目之后、链接之前；链接之后只剩 `---` 之类的收尾。
  const historyIndex = lines.findIndex((line) => /^→\s*\[回答历史\]\(\/private\/series\/答题历史\/.+\)$/u.test(line));
  if (historyIndex < 0) errors.push("缺少绝对回答历史链接");
  const answerLines = lines.slice(1, historyIndex < 0 ? lines.length : historyIndex)
    .filter((line) => line.trim() && line.trim() !== "---");
  if (answerLines.length > 15) errors.push(`答案记忆卡不得超过 15 行（当前 ${answerLines.length} 行，优先删二级补充或合并要点）`);
  if (!answerLines.length) errors.push("题目与回答历史链接之间必须有标准答案");
  // 锚点格式全库 574/574 都是「**锚点**：`一行口诀`」。原来只拦「首行不是编号/缩进/标题」，
  // 模型照着规范正文里的「记忆锚点」四个字另写了一种样式，照样能过关（实测漏进来过一条）。
  else if (!ANCHOR_LINE.test(answerLines[0])) {
    errors.push("答案第一行必须是锚点，写法固定为 **锚点**：`一行口诀`（例：**锚点**：`数组+链表+红黑树`）");
  }
  if (prose) {
    const body = answerLines.slice(1);
    if (!body.length) errors.push("锚点之后必须有回答内容");
    if (body.length > MAX_PROSE_LINES) {
      errors.push(`行为面的回答要短：锚点之后不超过 ${MAX_PROSE_LINES} 行口语，现在 ${body.length} 行`);
    }
    if (body.some((line) => /^\d+\.|^\s+-|^#/u.test(line))) {
      errors.push("行为面的回答写成一段口语即可，不要编号分点");
    }
  } else {
    const topLevel = answerLines.filter((line) => /^\d+\.\s+\*\*[^*]+\*\*/u.test(line));
    if (!topLevel.length || topLevel.length > 6) errors.push("答案必须包含 1–6 个编号加粗要点");
    // 主句上限按汉字当量算；报错要带上「第几条、超多少」，否则重写时模型不知道该改哪句
    const overlong = topLevel
      .map((line) => widthUnits(mainClause(line)))
      .map((units, index) => ({ index: index + 1, units }))
      .filter((item) => item.units > MAX_MAIN_UNITS);
    if (overlong.length) {
      const detail = overlong
        .map((item) => `第 ${item.index} 条 ${item.units} 字、超 ${item.units - MAX_MAIN_UNITS}`)
        .join("；");
      errors.push(`一级要点主句不得超过 ${MAX_MAIN_UNITS} 字（汉字当量）：${detail}`);
    }
    if (answerLines.some((line) => /^\s+-\s/.test(line) && !/^ {3}-\s/.test(line))) {
      errors.push("二级要点必须缩进 3 个空格");
    }
  }
  const fences = answerLines.reduce((state, line) => {
    if (line.trim().startsWith("```")) return { ...state, open: !state.open };
    return { ...state, codeLines: state.codeLines + (state.open ? 1 : 0) };
  }, { open: false, codeLines: 0 });
  if (fences.codeLines > 5) errors.push("代码示例不得超过 5 行");
  return errors;
}

export function buildQuestionBlock({ title, answer, historyUrl, prose = false, allowStar = false }: {
  title: string; answer: string; historyUrl: string | null; prose?: boolean; allowStar?: boolean;
}): string {
  const normalizedTitle = title.trim().replace(/^#+\s*/, "");
  // 不加结尾的 `---`：现有题库的题与题之间只有空行，加 `---` 会多渲染一条 <hr>
  const block = `## ${normalizedTitle}\n\n${answer.trim()}\n\n→ [回答历史](${historyUrl})\n`;
  const errors = validateQuestionBlock(block, { prose, allowStar });
  if (errors.length) throw new Error(`题目不符合《面试宝典文章格式规范》：${errors.join("；")}`);
  return block;
}
