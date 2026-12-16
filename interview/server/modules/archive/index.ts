import fs from "node:fs";
import path from "node:path";

import { buildQuestionBlock, dropSubBullets, normalizeAnchor, slugify, splitLongBullets } from "./format.ts";
import { normalizeTitle } from "../question/text.ts";
import type { Db } from "../../db/index.ts";
import type { Evaluation, Session } from "../../../shared/types.ts";
import type { QuestionIndex } from "../question/index.ts";
import type { InterviewAgent } from "../interview/interviewer.ts";

/**
 * 归档只用到题库索引与模型客户端的这几个方法，按结构收窄。
 * 用**索引访问类型**从原类取，而不是另抄一份签名 —— 抄一份的话，原方法一改就悄悄漂移了。
 * 好处是调用方（含测试）不必为了归档去建库、刷索引、配模型客户端。
 */
export interface ArchiveIndex {
  candidates: QuestionIndex["candidates"];
  /** 复用已有题时只读它两个字段，所以按结构收窄，不要求整行 */
  getById(id: string): { title: string; source_path: string } | undefined;
  refresh: QuestionIndex["refresh"];
}
export interface ArchiveAgent {
  judgeDuplicate: InterviewAgent["judgeDuplicate"];
  matchChapter: InterviewAgent["matchChapter"];
  reformatAnswer: InterviewAgent["reformatAnswer"];
}

function ensureInside(root: string, file: string): void {
  const relative = path.relative(path.resolve(root), path.resolve(file));
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("归档路径超出允许目录");
}

function appendAtomically(file: string, content: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, original + content, "utf8");
  fs.renameSync(temp, file);
  return original;
}

function restoreFile(file: string, existed: boolean, content: string): void {
  if (existed) fs.writeFileSync(file, content, "utf8");
  else if (fs.existsSync(file)) fs.unlinkSync(file);
}

function restoreFileIfUnchanged(file: string, written: string | null, existed: boolean, original: string): void {
  if (written === null) return;
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  if (current !== written) {
    console.warn(`跳过归档回滚，文件已被其他操作修改：${file}`);
    return;
  }
  restoreFile(file, existed, original);
}

export function mergeHistory(markdown: string, { chapter, title, date, rawAnswer }: {
  chapter: string; title: string; date: string; rawAnswer: string;
}) {
  const header = markdown.trim() ? markdown.trimEnd() : `# ${chapter} 面试答题记录\n\n---`;
  const entry = `- **${date}**：${rawAnswer.replace(/\s+/g, " ").trim()}`;
  const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^## ${escaped}\\s*$`, "mu").exec(header);
  if (!match) return `${header}\n\n## ${title}\n\n${entry}\n`;
  const sectionStart = match.index + match[0].length;
  const nextHeading = /^##\s+/mu.exec(header.slice(sectionStart));
  const insertAt = nextHeading ? sectionStart + nextHeading.index : header.length;
  return `${header.slice(0, insertAt).trimEnd()}\n\n${entry}\n\n${header.slice(insertAt).trimStart()}`.trimEnd() + "\n";
}

interface HistoryLocation {
  /** 盘上的答题记录文件 */
  file: string;
  /** 文档站里的绝对路径，题块末尾的「回答历史」链接用它 */
  url: string;
}

function historyLocation({ privateHistoryRoot, series, chapter }: {
  privateHistoryRoot: string; series: string; chapter: string;
}): HistoryLocation {
  const file = path.join(privateHistoryRoot, series, `${chapter}-答题记录.md`);
  const encodedSeries = encodeURIComponent(series).replaceAll("%2F", "/");
  const encodedChapter = encodeURIComponent(`${chapter}-答题记录.md`);
  return { file, url: `/private/series/答题历史/${encodedSeries}/${encodedChapter}` };
}

function listMarkdown(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listMarkdown(full, out);
    else if (entry.isFile() && entry.name.endsWith(".md")) out.push(full);
  }
  return out;
}

/** 知识库现有章节，按分类归拢：{ 分类名 → [{ name: 章节名, path: 相对路径 }] } */
function chaptersBySeries(knowledgeRoot: string): Map<string, Array<{ name: string; path: string }>> {
  const map = new Map<string, Array<{ name: string; path: string }>>();
  for (const file of listMarkdown(knowledgeRoot)) {
    const relative = path.relative(knowledgeRoot, file).split(path.sep).join("/");
    const [series, ...rest] = relative.split("/");
    if (!rest.length) continue; // 直接躺在知识库根下的文件不构成章节
    const chapters = map.get(series) ?? [];
    chapters.push({ name: path.basename(file, ".md"), path: relative });
    map.set(series, chapters);
  }
  return map;
}

/**
 * 没有指定章节时，由题目自报的 topic 决定归档位置：
 * 已有同名章节就归过去；名字对不上但该分类下有章节能覆盖，就归到那一章；
 * 都不是才新建。两种模式共用这一段，差别只在分类能不能自己挑：
 *
 * - 岗位定制（`seriesScope` 为空）：分类也由模型定，所以全库找同名章节
 * - 「全部」章节（`seriesScope` = 会话选的分类）：分类锁死，只在该分类下找和建，
 *   否则选着 Java 却在框架里落了一个文件，人会以为归档错了
 */
/**
 * 模型偶尔会把分类名一起写进 topic（实测返回过「Agent 开发：langgraph」），
 * 不剥掉就会新建出一个带前缀的怪章节文件。只剥开头的「分类：」这一种，别的一概不动。
 */
export function stripSeriesPrefix(topic: string, series: string): string {
  if (!series) return topic;
  for (const separator of ["：", ":"]) {
    const prefix = series + separator;
    if (topic.startsWith(prefix)) return topic.slice(prefix.length).trim() || topic;
  }
  return topic;
}

async function resolveOpenTarget({ question, knowledgeRoot, agent, seriesScope = "" }: {
  question: { title?: string; standardAnswer?: string; series?: string; topic?: string } | null | undefined;
  knowledgeRoot: string; agent: ArchiveAgent; seriesScope?: string;
}) {
  const series = seriesScope || String(question?.series ?? "").trim();
  const topic = stripSeriesPrefix(String(question?.topic ?? "").trim(), series);
  if (!topic) throw new Error("缺少题目归属的章节");
  if (/[\\/]/.test(topic)) throw new Error(`章节名不能包含路径分隔符：${topic}`);

  const bySeries = chaptersBySeries(knowledgeRoot);
  const wanted = topic.toLowerCase();
  const scoped = seriesScope ? (bySeries.get(seriesScope) ?? []) : null;
  for (const chapters of scoped ? [scoped] : bySeries.values()) {
    const exact = chapters.find((chapter) => chapter.name.toLowerCase() === wanted);
    if (exact) return exact.path;
  }

  // 模型会把跨两章的问题合并成一个新名字（实测造出过「Java 集合与并发」，而「集合」「多线程」都在）。
  // 新建之前先让它在已有章节里挑一次，避免知识库被近义章节越切越碎。
  const candidates = scoped ?? (bySeries.get(series) ?? []);
  if (candidates.length) {
    let picked = "";
    try {
      picked = await agent.matchChapter({ topic, series, chapters: candidates.map((chapter) => chapter.name) });
    } catch (error) {
      console.warn(`章节匹配失败，按新章节处理：${(error as Error).message}`);
    }
    const hit = candidates.find((chapter) => chapter.name === picked);
    if (hit) return hit.path;
  }

  if (!series || /[\\/]/.test(series)) throw new Error(`新建章节需要合法的知识分类名：${series || "(空)"}`);
  const target = path.join(knowledgeRoot, series, `${topic}.md`);
  ensureInside(knowledgeRoot, target);
  return path.relative(knowledgeRoot, target).split(path.sep).join("/");
}

/**
 * 软素质文档：落在这里的题按「行为面」形态校验（锚点 + 一段口语，不要求编号要点）。
 * 其余章节仍走技术题的卡片结构。
 */
const SOFT_SKILL_CHAPTER = "协作交流";

export function isBehavioralChapter(sourceRelative: string | null | undefined): boolean {
  return path.basename(String(sourceRelative ?? ""), ".md") === SOFT_SKILL_CHAPTER;
}

/**
 * 把一道题按《格式规范》写进知识库；校验不过时先让模型按规范重写再试。
 * 返回 { ok: true, historyUrl } 或 { ok: false, reason }。
 */
async function writeQuestionBlock({ agent, knowledgeRoot, privateHistoryRoot, sourceRelative, title, standardAnswer, allowStar = false }: {
  agent: ArchiveAgent; knowledgeRoot: string; privateHistoryRoot: string;
  sourceRelative: string; title: string; standardAnswer: string; allowStar?: boolean;
}) {
  const series = sourceRelative.split("/")[0];
  const chapter = path.basename(sourceRelative, ".md");
  const history = historyLocation({ privateHistoryRoot, series, chapter });
  const sourceFile = path.join(knowledgeRoot, sourceRelative);
  ensureInside(knowledgeRoot, sourceFile);
  ensureInside(privateHistoryRoot, history.file);
  const historyUrl = `${history.url}#${slugify(title)}`;
  const prose = isBehavioralChapter(sourceRelative);

  const append = (answer: string) => {
    const frontmatter = fs.existsSync(sourceFile)
      ? "\n"
      : `---\ntitle: ${JSON.stringify(chapter)}\ndate: ${new Date().toISOString().slice(0, 10)}\ncategories: [${JSON.stringify(series)}]\norder: 0\n---\n\n`;
    return appendAtomically(sourceFile, `${frontmatter}${buildQuestionBlock({ title, answer, historyUrl, prose, allowStar })}`);
  };
  const strip = (message = "") => message.replace(/^题目不符合《面试宝典文章格式规范》：/, "");
  let candidate = normalizeAnchor(standardAnswer);
  let lastReason = "";
  let ok = false;
  const tryAppend = (answer: string): boolean => {
    try {
      append(answer);
      return true;
    } catch (error) {
      // 始终保留最近一次**真实校验**的错误；重写环节自身的报错不覆盖它，
      // 否则缺锚点这类结构性问题会被「主句超长」之类的重写失败信息顶掉
      lastReason = strip((error as Error).message);
      return false;
    }
  };
  // 按错误类型选确定性修复：超行删二级补充（拆句只会更多行，救不了超行），主句超长拆二级。
  // 修不动（无二级行可删等）原样返回。
  const repair = (reason: string, answer: string): string => {
    if (reason.includes("不得超过 15 行")) return dropSubBullets(answer);
    if (reason.includes("主句不得超过")) return splitLongBullets(answer);
    return answer;
  };
  // 模型常把命令、英文标识符堆在一级主句里导致超标。归档时模型就在手边，重写优先——
  // 它产出的内容比机械拆句好；最多两轮，报错里带着「第几条、超多少」，它才知道该改哪句。
  for (let attempt = 0; !ok && attempt < 2; attempt += 1) {
    if (attempt === 0) ok = tryAppend(candidate);
    if (ok) break;
    try {
      candidate = await agent.reformatAnswer({ question: { title, standardAnswer }, errors: [lastReason], prose });
    } catch {
      // 重写不可用：lastReason 仍是原始校验错误，交给下面的确定性兜底
      break;
    }
    ok = tryAppend(candidate);
  }
  // 模型也救不回来时按错误类型做确定性兜底，一条 bullet 的风格问题不该等于整个知识点丢失。
  // 行为面没有分点，拆不了，直接报错。
  if (!ok && !prose) {
    const repaired = repair(lastReason, candidate);
    if (repaired !== candidate) ok = tryAppend(repaired);
    // 拆完主句可能又把行数顶超了，再修一轮
    if (!ok) {
      const again = repair(lastReason, repaired);
      if (again !== repaired) ok = tryAppend(again);
    }
  }
  return ok ? { ok: true, historyUrl } : { ok: false, reason: lastReason };
}

/** 补录：把归档时被跳过的一道题重新写进知识库（详情页的「再次归档」用）。 */
export async function refileQuestion({ agent, questionIndex, knowledgeRoot, privateHistoryRoot, chapterPath, title, standardAnswer, rawAnswer, existing = false }: {
  agent: ArchiveAgent; questionIndex: ArchiveIndex; knowledgeRoot: string;
  privateHistoryRoot: string; chapterPath: string; title: string; standardAnswer: string; rawAnswer?: string; existing?: boolean;
}) {
  const [series] = chapterPath.split("/");
  const chapter = path.basename(chapterPath, ".md");
  const history = historyLocation({ privateHistoryRoot, series, chapter });
  ensureInside(privateHistoryRoot, history.file);
  const written = existing ? { ok: true as const, historyUrl: history.url } : await writeQuestionBlock({
    agent, knowledgeRoot, privateHistoryRoot, sourceRelative: chapterPath, title, standardAnswer,
    // 标题来自已有记录（可能被人工标了 ⭐ 表示真题），补录时不该因为这个被拦下
    allowStar: true,
  });
  if (written.ok) {
    if (rawAnswer !== undefined) {
      const original = fs.existsSync(history.file) ? fs.readFileSync(history.file, "utf8") : "";
      const next = mergeHistory(original, { chapter, title, date: new Date().toISOString().slice(0, 10), rawAnswer });
      fs.mkdirSync(path.dirname(history.file), { recursive: true });
      fs.writeFileSync(history.file, next, "utf8");
    }
    await questionIndex.refresh();
  }
  return written;
}

/** 判重只是优化，不能因为一次 JSON 失败把候选人的作答整轮丢掉 */
async function judgeDuplicateSafe(agent: ArchiveAgent, title: string, candidates: unknown[]) {
  try {
    return await agent.judgeDuplicate({ title, candidates });
  } catch (error) {
    console.warn(`判重失败，按新题处理：${(error as Error).message}`);
    return { kind: "new" as const };
  }
}

export function createArchive({ questionIndex, agent, knowledgeRoot, privateHistoryRoot, db }: {
  questionIndex: ArchiveIndex; agent: ArchiveAgent; knowledgeRoot: string;
  privateHistoryRoot: string; db: Db;
}) {
  return async ({ session, question, rawAnswer, evaluation }: {
    session: Session;
    /** topic / series 由模型自报 —— 岗位定制与「全部」两条路要靠它们定位章节 */
    question: { title: string; standardAnswer?: string; topic?: string; series?: string; privateTopic?: boolean };
    rawAnswer: string; evaluation: Evaluation;
  }) => {
    const attemptKey = `${session.id}:${session.completedCount ?? 0}:${normalizeTitle(question.title)}`;
    if (db.prepare("SELECT 1 FROM attempts WHERE attempt_key=?").get(attemptKey)) return;
    const privateQuestion = question.privateTopic || session.mode === "hr"
      || (session.mode === "jd" && session.resumeFocus === "project")
      || /你(?:们|的|在|负责)|我的项目|我负责|项目中你/.test(question.title + " " + (question.standardAnswer ?? ""));
    const saveOnly = (status: "pending" | "failed"): { notice?: string; rollback: () => Promise<void> } => {
      const result = db.prepare("INSERT INTO attempts(session_id,question_title,raw_answer,evaluation,created_at,attempt_key,standard_answer,source_path,archive_status) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(session.id, question.title, rawAnswer, JSON.stringify(evaluation), new Date().toISOString(),
          attemptKey, normalizeAnchor(question.standardAnswer ?? ""), session.chapterPath, status);
      return { rollback: async () => { db.prepare("DELETE FROM attempts WHERE id=?").run(result.lastInsertRowid); } };
    };
    if (session.settings && (!session.settings.autoArchive || privateQuestion)) return saveOnly("pending");
    try {
      const candidates = await questionIndex.candidates(question.title, 5);
      const exact = candidates.find((candidate) => candidate.normalized_title === normalizeTitle(question.title));
      const decision = exact ? { kind: "existing", questionId: exact.id } : await judgeDuplicateSafe(agent, question.title, candidates);
      const decisionId = decision.kind === "existing" ? String(decision.questionId ?? "") : "";
      if (decision.kind === "existing" && !candidates.some((candidate) => candidate.id === decisionId)) {
        throw new Error(`模型判重返回了候选集之外的题目 ID：${decisionId || "(空)"}`);
      }
      const existing = decision.kind === "existing" ? questionIndex.getById(decisionId) : null;
      if (decision.kind === "existing" && !existing) throw new Error(`判重命中的题目不存在：${decisionId}`);
      const canonicalTitle = existing?.title ?? question.title;
      // 会话指定了章节就归到那一章；没指定（岗位定制、「全部」）则由题目自带的 topic 定位：
      // 岗位定制的分类也由模型定，「全部」则锁死在会话选的分类里
      const sourceRelative = existing?.source_path
        ?? (session.chapterPath
          ? session.chapterPath
          : await resolveOpenTarget({
              question, knowledgeRoot, agent,
              seriesScope: session.settings?.full || session.mode === "jd" ? "" : session.series,
            }));
      const sourceFile = path.join(knowledgeRoot, sourceRelative);
      ensureInside(knowledgeRoot, sourceFile);
      const series = sourceRelative.split("/")[0];
      const chapter = path.basename(sourceRelative, ".md");
      const history = historyLocation({ privateHistoryRoot, series, chapter });
      ensureInside(privateHistoryRoot, history.file);

      const date = new Date().toISOString().slice(0, 10);
      const publicExisted = fs.existsSync(sourceFile);
      const publicBefore = publicExisted ? fs.readFileSync(sourceFile, "utf8") : "";
      const historyExisted = fs.existsSync(history.file);
      const historyOriginal = historyExisted ? fs.readFileSync(history.file, "utf8") : "";
      const historyNext = mergeHistory(historyOriginal, { chapter, title: canonicalTitle, date, rawAnswer });
      let attemptId = null;
      let notice = null;
      let publicWritten = null;
      let historyWritten = null;
      try {
        if (!existing) {
          const written = await writeQuestionBlock({
            agent, knowledgeRoot, privateHistoryRoot, sourceRelative,
            title: question.title, standardAnswer: question.standardAnswer ?? "",
          });
          if (!written.ok) {
            // 重写也救不回来才跳过入库；下面的回答记录照常写入，并把原因回报给调用方。
            notice = `未写入知识库：${written.reason}`;
            console.warn(`题目未写入知识库（${sourceRelative}）：${written.reason}`);
          }
        }
        publicWritten = fs.existsSync(sourceFile) ? fs.readFileSync(sourceFile, "utf8") : null;
        fs.mkdirSync(path.dirname(history.file), { recursive: true });
        const historyTemp = `${history.file}.${process.pid}.tmp`;
        fs.writeFileSync(historyTemp, historyNext, "utf8");
        fs.renameSync(historyTemp, history.file);
        historyWritten = historyNext;
        const inserted = db.prepare("INSERT INTO attempts(session_id,question_title,raw_answer,evaluation,created_at,attempt_key,standard_answer,question_id,source_path,archive_status) VALUES(?,?,?,?,?,?,?,?,?,?)")
          .run(
            session.id, canonicalTitle, rawAnswer, JSON.stringify(evaluation), new Date().toISOString(), attemptKey,
            normalizeAnchor(question.standardAnswer ?? ""), decision.kind === "existing" ? decisionId : "", sourceRelative,
            notice ? "failed" : existing ? "linked" : "archived",
          );
        attemptId = inserted.lastInsertRowid;
        await questionIndex.refresh();
      } catch (error) {
        restoreFileIfUnchanged(sourceFile, publicWritten, publicExisted, publicBefore);
        restoreFileIfUnchanged(history.file, historyWritten, historyExisted, historyOriginal);
        if (attemptId !== null) db.prepare("DELETE FROM attempts WHERE id=?").run(attemptId);
        await questionIndex.refresh().catch(() => {});
        throw error;
      }
      let rolledBack = false;
      const rollback = async () => {
        if (rolledBack) return;
        rolledBack = true;
        restoreFileIfUnchanged(sourceFile, publicWritten, publicExisted, publicBefore);
        restoreFileIfUnchanged(history.file, historyWritten, historyExisted, historyOriginal);
        if (attemptId !== null) db.prepare("DELETE FROM attempts WHERE id=?").run(attemptId);
        await questionIndex.refresh().catch(() => {});
      };
      return { ...(notice ? { notice } : {}), rollback };
    } catch (error) {
      if (!session.settings) throw error;
      return { ...saveOnly("failed"), notice: "自动归档失败" };
    }
  };
}
