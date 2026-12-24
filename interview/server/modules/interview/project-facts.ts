/**
 * 项目事实底稿：从 private 的「面试准备/项目事实」目录读取各项目的「事实速查」段。
 * 按当前题的题干、归属章节和考点定位对应项目，只注入命中的资料。
 *
 * 路径跟着简历走（<简历所在目录>/面试准备/项目事实），换人只改简历配置，不写死目录名。
 */

import fs from "node:fs";
import path from "node:path";
import type { Session } from "../../../shared/types.ts";

/** 相对简历所在目录的底稿路径 */
const FACTS_SUBDIR = path.join("面试准备", "项目事实");
/** 底稿里给答案生成摘取的小节标题（完整文档留给人工复盘） */
const FACTS_SECTION_HEADING = "## 事实速查（答案生成用）";
/** 匹配词行：`匹配词：FlowMind、flowmind` */
const ALIAS_PREFIX = "匹配词：";
/** 单次注入上限，防止底稿写长了把 prompt 撑爆 */
const MAX_FACTS_CHARS = 2_400;
/** 目录里给模型看的一句话简介长度 */
const BRIEF_MAX_CHARS = 60;

export interface ProjectFact {
  name: string;
  aliases: string[];
  brief: string;
  content: string;
}

export function projectFactsDir(resumePath: string): string {
  return path.join(path.dirname(path.resolve(resumePath)), FACTS_SUBDIR);
}

/** 取出「事实速查」小节正文（到下一个二级标题为止） */
function extractFactSection(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === FACTS_SECTION_HEADING);
  if (start < 0) return "";
  const body: string[] = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^##\s/.test(lines[index])) break;
    body.push(lines[index]);
  }
  return body.join("\n").trim();
}

function parseAliases(section: string): { aliases: string[]; content: string } {
  const lines = section.split(/\r?\n/);
  const aliasIndex = lines.findIndex((line) => line.trim().startsWith(ALIAS_PREFIX));
  if (aliasIndex < 0) return { aliases: [], content: section };
  const aliases = lines[aliasIndex]
    .trim()
    .slice(ALIAS_PREFIX.length)
    .split(/[、,，]/u)
    .map((item) => item.trim())
    .filter(Boolean);
  const content = lines.filter((_line, index) => index !== aliasIndex).join("\n").trim();
  return { aliases, content };
}

/** 简介取速查段第一条要点，够模型判断是否值得查阅 */
function briefOf(content: string): string {
  const firstBullet = content.split(/\r?\n/).map((line) => line.trim()).find((line) => line.startsWith("- "));
  const text = (firstBullet ? firstBullet.slice(2) : content).replace(/\s+/g, " ").trim();
  return text.length > BRIEF_MAX_CHARS ? `${text.slice(0, BRIEF_MAX_CHARS)}…` : text;
}

/** 读某份简历旁边的项目事实底稿；目录不存在或没有速查段时返回空数组（不抛错） */
export function readProjectFacts(resumePath: string | undefined): ProjectFact[] {
  if (!resumePath) return [];
  try {
    const dir = projectFactsDir(resumePath);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
    const facts: ProjectFact[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name.toLowerCase() === "readme.md") continue;
      const markdown = fs.readFileSync(path.join(dir, entry.name), "utf8");
      const { aliases, content } = parseAliases(extractFactSection(markdown));
      if (!content) continue;
      const clipped = content.length > MAX_FACTS_CHARS ? `${content.slice(0, MAX_FACTS_CHARS)}…` : content;
      facts.push({
        name: entry.name.replace(/\.md$/iu, ""),
        aliases,
        brief: briefOf(clipped),
        content: clipped,
      });
    }
    return facts;
  } catch {
    return [];
  }
}

/** 按模型请求的项目名（或别名，允许是完整名称的一部分）找回对应底稿 */
export function findProjectFact(facts: ProjectFact[], requested: string): ProjectFact | null {
  const wanted = requested.trim().toLowerCase();
  if (!wanted) return null;
  for (const fact of facts) {
    const names = [fact.name, ...fact.aliases].map((name) => name.trim().toLowerCase());
    if (names.some((name) => name === wanted)) return fact;
  }
  for (const fact of facts) {
    const names = [fact.name, ...fact.aliases].map((name) => name.trim().toLowerCase());
    if (names.some((name) => name.includes(wanted) || wanted.includes(name))) return fact;
  }
  return null;
}

/** 按文本命中项目（项目题强制注入用）：别名或项目名出现在文本中即命中，命中词越长越优先 */
export function matchProjectFact(facts: ProjectFact[], text: string): ProjectFact | null {
  const haystack = text.toLowerCase();
  if (!haystack.trim()) return null;
  let best: ProjectFact | null = null;
  let bestScore = 0;
  for (const fact of facts) {
    for (const needle of [fact.name, ...fact.aliases]) {
      const trimmed = needle.trim().toLowerCase();
      if (trimmed.length > bestScore && haystack.includes(trimmed)) {
        best = fact;
        bestScore = trimmed.length;
      }
    }
  }
  return best;
}

export function projectEvidence(session: Pick<Session, "resumePath" | "chapterPath" | "series">, question: {
  title?: unknown;
  prompt?: unknown;
  phase?: unknown;
  topic?: unknown;
  projectName?: unknown;
}, focus?: string): { fact: ProjectFact | null; inScope: boolean } {
  const inScope = session.series === "我的项目" || question.phase === "project" || Boolean(question.projectName);
  if (question.phase === "basics" || question.phase === "view") return { fact: null, inScope: false };
  const facts = readProjectFacts(session.resumePath);
  const named = typeof question.projectName === "string" ? findProjectFact(facts, question.projectName) : null;
  const match = (value: unknown) => typeof value === "string" ? matchProjectFact(facts, value) : null;
  const fact = named ?? match(`${question.title ?? ""}\n${question.prompt ?? ""}`)
    ?? match(question.topic) ?? (inScope ? match(focus) ?? match(session.chapterPath) : null);
  return { fact, inScope: inScope || Boolean(fact) };
}

export function projectEvidenceBlock({ fact, inScope }: ReturnType<typeof projectEvidence>): string {
  if (fact) return `\n\n【项目事实 · ${fact.name}】\n${fact.content}`;
  return inScope ? "\n\n【项目事实】未定位到与本题对应的资料。项目做法只能引用候选人已明确说明的内容，其他细节说明待确认。" : "";
}

/** 给模型看的项目目录：只列名字与一句话简介，不泄露正文 */
export function factsCatalogText(facts: ProjectFact[]): string {
  return facts.map((fact) => `- ${fact.name}：${fact.brief}`).join("\n");
}
