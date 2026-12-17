import type { Db } from "../../db/index.ts";
import { answerFramework, type AnswerFramework } from "./framework.ts";

export interface FrameworkRow { id: number; sessionId: string; content: string; payload: string | null }

export function frameworkRows(db: Db): FrameworkRow[] {
  return db.prepare("SELECT id,session_id AS sessionId,content,payload FROM messages WHERE kind='question' ORDER BY id")
    .all() as unknown as FrameworkRow[];
}

export function needsModelFramework(row: FrameworkRow): boolean {
  try {
    const payload = row.payload ? JSON.parse(row.payload) : null;
    return payload?.frameworkSource !== "model" || !answerFramework(payload.framework);
  } catch { return true; }
}

/** 逐题补判并用旧 payload 作条件更新，避免覆盖运行中的面试消息。失败项保留原样，重跑即可续上。force=true 时连模型已判过的题也重判。 */
export async function backfillFrameworks(
  db: Db,
  rows: FrameworkRow[],
  choose: (question: string) => Promise<AnswerFramework>,
  force = false,
) {
  const targets = force ? rows : rows.filter(needsModelFramework);
  const latest = new Map<string, number>();
  for (const row of rows) latest.set(row.sessionId, row.id);
  let updated = 0;
  const failed: number[] = [];
  for (const row of targets) {
    try {
      const parsed: unknown = row.payload ? JSON.parse(row.payload) : {};
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("题目元数据格式无效");
      const framework = await choose(row.content);
      const payload = { ...parsed, framework, frameworkSource: "model" };
      const change = db.prepare("UPDATE messages SET payload=? WHERE id=? AND payload IS ?")
        .run(JSON.stringify(payload), row.id, row.payload).changes;
      if (!change) { failed.push(row.id); continue; }
      updated += 1;

      // 仅同步当前仍在进行的最后一道题；历史题只需要更新消息 payload。
      if (latest.get(row.sessionId) !== row.id) continue;
      const session = db.prepare("SELECT status,current_question AS currentQuestion FROM sessions WHERE id=?")
        .get(row.sessionId) as { status: string; currentQuestion: string | null } | undefined;
      if (!session || !["active", "paused"].includes(session.status) || !session.currentQuestion) continue;
      const question = JSON.parse(session.currentQuestion) as Record<string, unknown>;
      if (String(question.prompt ?? question.title ?? "") !== row.content) continue;
      db.prepare("UPDATE sessions SET current_question=? WHERE id=? AND current_question=?")
        .run(JSON.stringify({ ...question, framework }), row.sessionId, session.currentQuestion);
    } catch { failed.push(row.id); }
  }
  return { updated, failed };
}
