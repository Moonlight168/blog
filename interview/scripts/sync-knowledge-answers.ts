/**
 * 把数据库里已重写的标准答案同步回知识库 Markdown。
 *
 * 只替换题目下的答案块，「回答历史」链接原样保留；格式不合法时跳过并报告，
 * 不会写坏原有文件。
 */
import fs from "node:fs";
import path from "node:path";

import { config } from "../server/infra/config/index.ts";
import { db } from "../server/context.ts";
import { asRows } from "../server/db/index.ts";
import { buildQuestionBlock } from "../server/modules/archive/format.ts";

interface AnswerRow {
  question_title: string;
  source_path: string;
  standard_answer: string;
  mode: string;
}

function log(message: string): void {
  process.stdout.write(`${message}\n`);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function answerRows(): AnswerRow[] {
  return asRows<AnswerRow>(db.prepare(`
    SELECT a.question_title, a.source_path, a.standard_answer, s.mode
    FROM attempts a JOIN sessions s ON s.id = a.session_id
    WHERE a.source_path <> '' AND a.standard_answer <> ''
    ORDER BY a.id
  `).all());
}

function replaceSection(content: string, row: AnswerRow): string | null {
  const heading = new RegExp(`^## ${escapeRegExp(row.question_title)}\\s*$`, "mu").exec(content);
  if (!heading) return null;
  const start = heading.index;
  const next = /^##\s+/mu.exec(content.slice(start + heading[0].length));
  const end = next ? start + heading[0].length + next.index : content.length;
  const section = content.slice(start, end);
  const link = /→ \[回答历史\]\(([^)]+)\)/u.exec(section);
  if (!link) return null;
  const block = buildQuestionBlock({
    title: row.question_title,
    answer: row.standard_answer,
    historyUrl: link[1],
    prose: row.mode === "hr",
    allowStar: row.question_title.includes("⭐") || section.includes("⭐"),
  });
  return content.slice(0, start) + block + (end < content.length ? "\n" : "") + content.slice(end);
}

function syncFile(file: string, rows: AnswerRow[]): { replaced: number; missed: string[] } {
  let content = fs.readFileSync(file, "utf8");
  const missed: string[] = [];
  let replaced = 0;
  for (const row of rows) {
    const next = replaceSection(content, row);
    if (next === null) {
      missed.push(row.question_title);
      continue;
    }
    content = next;
    replaced += 1;
  }
  if (replaced > 0) fs.writeFileSync(file, content, "utf8");
  return { replaced, missed };
}

function main(): void {
  const grouped = new Map<string, AnswerRow[]>();
  for (const row of answerRows()) {
    const file = path.join(config.knowledgeRoot, row.source_path);
    const list = grouped.get(file) ?? [];
    list.push(row);
    grouped.set(file, list);
  }
  let total = 0;
  for (const [file, rows] of grouped) {
    if (!fs.existsSync(file)) {
      log(`文件不存在，跳过：${file}`);
      continue;
    }
    try {
      const result = syncFile(file, rows);
      total += result.replaced;
      log(`${path.relative(config.knowledgeRoot, file)}：替换 ${result.replaced} 题`);
      result.missed.forEach((title) => log(`  未找到题目：${title}`));
    } catch (error) {
      log(`跳过 ${file}：${(error as Error).message}`);
    }
  }
  log(`同步完成，共替换 ${total} 题`);
}

main();
