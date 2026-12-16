import { HttpError, type Route } from "./router.ts";
import { PATTERN } from "../../shared/routes.ts";
import { config } from "../infra/config/index.ts";
import { refileQuestion } from "../modules/archive/index.ts";
import { normalizeTitle } from "../modules/question/text.ts";
import { agent, db, questionIndex, rowToSession, withArchiveLock } from "../context.ts";

/**
 * 补录：把一场面试里被跳过的那道题重新归档进知识库。
 *
 * 路径挂在 interviews 下（入口在面试详情页），但它是**归档域**的操作 ——
 * 校验、写题块、写答题历史全在 modules/archive 里，这里只做参数准备与串行化。
 */
export default [
  {
    method: "POST",
    pattern: PATTERN.interviewArchiveAnswer,
    handler: async ({ params, body }) => withArchiveLock(async () => {
      const session = rowToSession(db.prepare("SELECT * FROM sessions WHERE id=?").get(params.id) as never);
      if (!session) throw new HttpError(404, "面试记录不存在");
      const attempt = db.prepare("SELECT * FROM attempts WHERE id=? AND session_id=?").get(Number(params.index), session.id);
      if (!attempt) throw new HttpError(404, "作答记录不存在");

      if (session.status !== "completed" || Number(attempt.revealed)) throw new HttpError(409, "只能归档已结束面试中的有效作答");
      if (["archived", "linked"].includes(String(attempt.archive_status))) return { ok: true };
      if (body.confirmPublic !== true) throw new HttpError(400, "请确认题干和答案已经去除个人及业务敏感信息");
      const title = String(body.title ?? attempt.question_title).trim();
      // 已经入库就直接返回，避免重复追加
      const already = db.prepare("SELECT id,title,source_path,history_url FROM questions WHERE normalized_title=?").get(normalizeTitle(title));


      // 标准答案优先用归档时存下的；旧记录没存，就用会话当前题兜底
      const current = session.currentQuestion as any;
      const fallback = current && normalizeTitle(current.title) === normalizeTitle(title) ? current.standardAnswer : "";
      const standardAnswer = String(body.standardAnswer ?? (attempt.standard_answer || fallback)).trim();
      if (!standardAnswer) throw new HttpError(400, "这题的标准答案没有留存，无法补录");

      const chapterPath = String(already?.source_path ?? body.chapterPath ?? attempt.source_path ?? "").trim() || session.chapterPath;
      if (!/^[^./\\][^/\\]*\/[^./\\][^/\\]*\.md$/u.test(chapterPath)) throw new HttpError(400, "请选择分类与章节，格式为 分类/章节.md");

      const result = await refileQuestion({
        agent,
        questionIndex,
        knowledgeRoot: config.knowledgeRoot,
        privateHistoryRoot: config.privateHistoryRoot,
        chapterPath,
        title: String(already?.title ?? title),
        standardAnswer,
        rawAnswer: String(attempt.raw_answer),
        existing: Boolean(already),
      });
      if (!result.ok) {
        db.prepare("UPDATE attempts SET archive_status='failed' WHERE id=?").run(attempt.id);
        throw new HttpError(400, `归档失败：${result.reason}`);
      }
      const target = already ?? db.prepare("SELECT id FROM questions WHERE normalized_title=? AND source_path=?").get(normalizeTitle(title), chapterPath);
      db.prepare("UPDATE attempts SET archive_status=?, question_id=?, source_path=? WHERE id=?")
        .run(already ? "linked" : "archived", String(target?.id ?? ""), chapterPath, attempt.id);
      return { historyUrl: result.historyUrl, sourcePath: chapterPath };
    }),
  },
] as Route[];
