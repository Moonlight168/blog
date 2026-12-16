import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { HttpError, type Route } from "./router.ts";
import { PATTERN, type DocumentKind } from "../../shared/routes.ts";
import { EVENT } from "../../shared/events.ts";
import { config } from "../infra/config/index.ts";
import { decorateCommits } from "../infra/git/subject.ts";
import { requireRepo } from "../infra/git/repo.ts";
import { setDirectory } from "../infra/config/env-dir.ts";
import { editorAgent, documentRuns, documentRunResults, isAllowedJob, isAllowedResume, readResume } from "../context.ts";
import {
  commitDocument, discardDocument, documentContentAt, documentHistory, documentWorkingDiff,
  listResumeGroups, listSelfIntros, readDocument, resolverOf, rollbackDocument, writeDocument,
} from "../modules/document/index.ts";
import { findBrowser, htmlToPdf, pdfFileName, rememberPreview, previewBytes, savePreview } from "../modules/document/pdf.ts";
import { randomUUID } from "node:crypto";

/**
 * 简历编辑稿与自我介绍：两个可版本化文档实例的 HTTP 边界。
 *
 * 领域层对两者一视同仁（正文一律叫 content），前端看到的字段名不同
 * （简历是 html、自我介绍是 markdown）—— 转换只发生在这个文件里。
 */

export function kindOf(params: Record<string, string>): DocumentKind {
  const kind = params.kind;
  if (kind !== "resume" && kind !== "self-intro") throw new HttpError(404, `未知的文档类型：${kind}`);
  return kind;
}

function fileOf(body: any): string {
  return String(body.file ?? "");
}

/** 同一份文档同一时间只该有一轮改稿；状态查询与取消都按这个键找 */
function runKeyOf(kind: DocumentKind, file: string): string {
  return `${kind}:${file}`;
}

function contentOf(body: any, kind: DocumentKind): string {
  return String((kind === "resume" ? body.html : body.markdown) ?? "");
}

/**
 * 保存的共同流程：先确认能提交，再把「编辑器打开期间被别处改过」的那份存档，最后写盘 + 提交。
 *
 * 不做「报冲突让你二选一」—— 那会卡住保存；先存档则两边都不会丢，git 里都能翻到。
 */
async function saveFlow(kind: DocumentKind, input: any): Promise<unknown> {
  const file = fileOf(input);
  const body = contentOf(input, kind);
  if (!body.trim()) throw new HttpError(400, kind === "resume" ? "简历内容不能为空" : "自我介绍不能为空");

  const current = readDocument(kind, config.resumeDir, file);
  // 没有可提交的仓库就整个拒绝，一个字节都不写：写下去会变成「盘上是新的、历史里没有」，
  // 而界面按 git 算出来的「未保存」也永远提交不掉
  try {
    requireRepo(current.path);
  } catch (error) {
    throw new HttpError(400, (error as Error).message);
  }

  const written = writeDocument(kind, config.resumeDir, file, body);

  /**
   * `commit:false` = 编辑器边改边落盘的那一次：只写文件，不提交、也不问模型。
   *
   * 编辑器没有「缓冲区」这一层 —— 网页里敲的字和 AI 改的字都直接落在同一个文件上
   * （git 的工作区），只有点「保存」才提交。所以这一步必须便宜。
   */
  if (input.commit === false) {
    return { ...written, uncommitted: readDocument(kind, config.resumeDir, file).uncommitted, commit: null };
  }

  // 先写盘、再问模型：模型要看的是**真实改动的行**，改动得先落到工作区。
  // diff 由服务端 git 取好喂给模型（模型不碰命令行）；取不到 diff 或模型失败就
  // **不提交**，让用户稍后重试 —— 绝不把失败自白当成提交信息写进历史。
  const provided = String(input.message ?? "").trim();
  const message = provided || await commitMessageFor(kind, current);
  if (message === null) {
    return { ...written, commit: { committed: false, reason: SAVE_FAILED_HINT }, uncommitted: true };
  }
  const commit = commitDocument(kind, config.resumeDir, file, message);
  // 提交成了、或内容本来就和 HEAD 一样，都算「盘上没有未提交的改动」
  return { ...written, commit, uncommitted: !(commit.committed || commit.unchanged) };
}

/** 生成提交信息 / 提交失败时给用户的一句话 —— 编辑器本就边改边落盘，不必再说「已存盘」 */
const SAVE_FAILED_HINT = "保存失败，请稍后重试";

/**
 * 让模型根据服务端取好的 diff 写提交信息。
 * 拿不到 diff 或生成失败都返回 null，调用方据此放弃这次提交（内容已在盘上，用户稍后重试）。
 */
async function commitMessageFor(kind: DocumentKind, current: { file: string }): Promise<string | null> {
  const diff = documentWorkingDiff(kind, config.resumeDir, current.file);
  if (diff === null) {
    console.error(`[commit-msg] 读不到 ${current.file} 的工作区 diff，本次不提交`);
    return null;
  }
  // 盘上和 HEAD 一致时没有要描述的改动，直接走提交（commitFile 会回报 unchanged），不必问模型
  if (!diff.trim()) return `${kind === "resume" ? "简历" : "自我介绍"}：编辑器保存`;
  try {
    return await editorAgent.commitMessage({ diff });
  } catch (error) {
    console.error(`[commit-msg] ${current.file} 生成提交信息失败，本次不提交：${(error as Error).message}`);
    return null;
  }
}

/**
 * 自我介绍可选的写作依据：参考简历与目标岗位 JD。
 *
 * 只认简历目录内真实存在的文件（与面试页选简历同一套校验），传了但不合法就直接报错 ——
 * 静默忽略会让用户以为 AI 看了简历，实际没看。
 */
const BASIS_MAX_CHARS = 12_000;

function readBasis(body: any) {
  const pick = (raw: unknown, label: string, allowed: (file: unknown, root: string) => boolean) => {
    const file = String(raw ?? "").trim();
    if (!file) return null;
    if (!allowed(file, config.resumeDir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      throw new HttpError(400, `${label}必须是简历目录下的 Markdown / TXT / HTML 文件`);
    }
    return file;
  };
  const resume = pick(body.resumePath, "参考简历", isAllowedResume);
  const job = pick(body.jobPath, "目标岗位", isAllowedJob);
  return {
    resume: resume ? { name: path.basename(resume, path.extname(resume)), text: readResume(resume).slice(0, BASIS_MAX_CHARS) } : null,
    job: job ? { name: path.basename(job, path.extname(job)), text: readResume(job).slice(0, BASIS_MAX_CHARS) } : null,
  };
}

/**
 * 让 agent 自己改文件。
 *
 * 模型用 pi 的 read/edit/write 直接改盘上那份稿子，服务端**不看它改了什么** ——
 * 没有输出校验、没有「找—换」契约、没有样式比对。改坏有两条退路：编辑器里的
 * 「放弃改动」（git checkout）与历史里回滚到某一版。
 *
 * 「改没改」由**前后文件内容比对**得出，不需要模型报告 —— 于是前端的
 * {action, reply, html} 契约原样保留。
 */
async function reviseFlow(
  kind: DocumentKind,
  body: any,
  onEvent?: (event: { type: string; [key: string]: unknown }) => void,
  signal?: AbortSignal,
): Promise<unknown> {
  const instruction = String(body.instruction ?? "").trim();
  if (!instruction) throw new HttpError(400, "请说明想怎么改");

  const file = fileOf(body);
  const target = resolverOf(kind).resolve(config.resumeDir, file);
  if (!target) throw new HttpError(404, resolverOf(kind).missing(file));

  const before = fs.existsSync(target.path) ? fs.readFileSync(target.path, "utf8") : "";
  // 只有自我介绍页会传写作依据；简历页不传，这里也不会去读
  const basis = kind === "self-intro" ? readBasis(body) : undefined;
  const outcome = await editorAgent.revise({
    kind,
    file: path.basename(target.path),
    dir: path.dirname(target.path),
    instruction,
    basis,
    onEvent,
    signal,
  });
  const current = readDocument(kind, config.resumeDir, file);
  const changed = outcome.content !== before;

  return {
    action: changed ? "revise" : "answer",
    reply: outcome.reply,
    // 模型直接改的是文件，改没改、提交没提交都由 git 说了算 —— 前端照着它显示「未保存」
    uncommitted: current.uncommitted,
    ...(changed ? { [contentKeyOf(kind)]: outcome.content } : {}),
  };
}

function readFlow(kind: DocumentKind, query: URLSearchParams): unknown {
  const wanted = query.get("file") ?? "";
  const resolver = resolverOf(kind);

  if (kind === "resume") {
    const people = listResumeGroups(config.resumeDir).map((group) => ({
      id: group.id,
      label: group.label,
      resumes: group.resumes.map((item) => ({ file: item.file, name: item.name })),
    }));
    const pick = wanted || people[0]?.resumes[0]?.file || "";
    if (!pick) {
      return {
        people, file: "", name: "", path: "", html: "", mtime: null,
        versioned: false, uncommitted: false,
        exportDir: config.resumeExportDir, browser: findBrowser(config.browserPath),
        pathPickerEnabled: process.platform === "win32",
      };
    }
    if (!resolver.resolve(config.resumeDir, pick)) throw new HttpError(404, `没有这份简历：${pick}`);
    const current = readDocument(kind, config.resumeDir, pick);
    return {
      people, file: current.file, name: current.name, path: current.path,
      html: current.content, mtime: current.mtime, versioned: Boolean(current.repo),
      uncommitted: current.uncommitted,
      exportDir: config.resumeExportDir, browser: findBrowser(config.browserPath),
      pathPickerEnabled: process.platform === "win32",
    };
  }

  const files = listSelfIntros(config.resumeDir).map((item) => ({ file: item.file, name: item.name }));
  const target = resolver.resolve(config.resumeDir, wanted) ?? resolver.fallback(config.resumeDir);
  if (!target) {
    return { files, file: "", name: "", path: "", exists: false, markdown: "", mtime: null, versioned: false, uncommitted: false };
  }
  const current = readDocument(kind, config.resumeDir, target.file);
  return {
    files,
    file: current.file, name: current.name, path: current.path, exists: current.exists,
    markdown: current.content, mtime: current.mtime,
    versioned: Boolean(current.repo), uncommitted: current.uncommitted,
  };
}

/** 正文在协议里叫什么，由文档类型决定；领域层只认 content */
function contentKeyOf(kind: DocumentKind): "html" | "markdown" {
  return kind === "resume" ? "html" : "markdown";
}

/** 6 个操作对两种文档是同构的，所以只写一遍、按 :kind 分派 */
const shared: Route[] = [
  {
    method: "POST", pattern: PATTERN.documentResetChat,
    handler: async ({ params, body }) => {
      const kind = kindOf(params);
      const file = fileOf(body);
      const target = resolverOf(kind).resolve(config.resumeDir, file);
      if (!target) throw new HttpError(404, resolverOf(kind).missing(file));
      await editorAgent.resetConversation({ kind, dir: path.dirname(target.path), file: path.basename(target.path) });
      return { cleared: true };
    },
  },
  { method: "GET", pattern: PATTERN.document, handler: ({ params, query }) => readFlow(kindOf(params), query) },
  { method: "POST", pattern: PATTERN.document, handler: ({ params, body }) => saveFlow(kindOf(params), body) },
  {
    /**
     * 让 AI 改这份文档。带 stream:true 时走 NDJSON —— 改稿要 5～10 秒，
     * 全程只转一个圈用户不知道在干什么，得把「正在读」「正在改」推出来。
     */
    method: "POST",
    pattern: `${PATTERN.document}/revise`,
    stream: true,
    handler: async ({ params, body, response }) => {
      const kind = kindOf(params);
      const streaming = body.stream === true;
      const emit = (event: { type: string; [key: string]: unknown }) => {
        if (!streaming || response.destroyed || response.writableEnded) return;
        if (!response.headersSent) {
          response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", Connection: "keep-alive" });
        }
        response.write(`${JSON.stringify(event)}\n`);
      };

      /**
       * 连接断开不再等于放弃这一轮：切后台、锁屏、切页面、网络抖一下都只是「人暂时不在」，
       * 模型仍在服务端直接改文件，理应改完。稿件改到一半停住、用户回来看到半截，比多等几十秒更糟。
       * 真正的「停止」走 /cancel，只有显式中断才 abort。
       */
      const key = runKeyOf(kind, fileOf(body));
      const controller = new AbortController();
      documentRuns.set(key, controller);
      documentRunResults.delete(key);

      /**
       * 模型在思考、调用工具时可能几十秒不吐一个字。手机网络（4G / 校园网 NAT）
       * 会把这么久没数据的连接判成僵死并掐断，前端拿到的就是 "Failed to fetch"。
       * 每 5 秒发一个空事件只是为了保持连接活跃，前端会忽略它。
       */
      const heartbeat = streaming ? setInterval(() => emit({ type: "ping" }), 5_000) : undefined;

      try {
        const payload = await reviseFlow(kind, body, emit, controller.signal);
        documentRunResults.set(key, {});
        if (streaming) {
          if (!response.destroyed) {
            if (!response.headersSent) response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
            response.end(`${JSON.stringify({ type: EVENT.result, data: payload })}\n`);
          }
          return;
        }
        return payload;
      } catch (error) {
        const aborted = controller.signal.aborted;
        documentRunResults.set(key, { error: aborted ? "已停止" : (error as Error).message || "AI 处理失败" });
        // 主动停止或客户端已经走了：连接没了，写什么都没人看，也没必要当成错误往上抛
        if (aborted) return;
        if (!streaming) throw error;
        if (!response.destroyed) {
          if (!response.headersSent) response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
          response.end(`${JSON.stringify({ type: EVENT.error, error: (error as Error).message || "AI 处理失败" })}\n`);
        }
      } finally {
        if (heartbeat) clearInterval(heartbeat);
        // 只有仍是自己那一轮才删：中途被新一轮接管时不要抹掉别人的登记
        if (documentRuns.get(key) === controller) documentRuns.delete(key);
      }
    },
  },
  {
    /** 后台改稿状态：切后台 / 断网回来先问它，改完了再把盘上的内容读回来 */
    method: "GET",
    pattern: PATTERN.documentReviseStatus,
    handler: ({ params, query }) => {
      const key = runKeyOf(kindOf(params), String(query.get("file") ?? ""));
      const result = documentRunResults.get(key);
      return { running: documentRuns.has(key), finished: Boolean(result), error: result?.error };
    },
  },
  {
    /** 停止改稿：只中断服务端这一轮模型调用，稿件保留改到的部分 */
    method: "POST",
    pattern: PATTERN.documentCancel,
    handler: ({ params, body }) => {
      const key = runKeyOf(kindOf(params), fileOf(body));
      const run = documentRuns.get(key);
      run?.abort(new Error("已取消本次 AI 改稿"));
      return { cancelled: Boolean(run) };
    },
  },
  {
    method: "GET",
    pattern: `${PATTERN.document}/history`,
    handler: ({ params, query }) => {
      const kind = kindOf(params);
      return { commits: decorateCommits(documentHistory(kind, config.resumeDir, query.get("file") ?? "")) };
    },
  },
  {
    method: "POST",
    pattern: `${PATTERN.document}/history`,
    handler: ({ params, body }) => {
      const kind = kindOf(params);
      try {
        return { [contentKeyOf(kind)]: documentContentAt(kind, config.resumeDir, fileOf(body), String(body.hash ?? "")) };
      } catch (error) {
        throw new HttpError(404, (error as Error).message);
      }
    },
  },
  {
    // 回滚只写工作区，不提交 —— 用户满意了再点「保存」才成一版
    method: "POST",
    pattern: `${PATTERN.document}/rollback`,
    handler: ({ params, body }) => {
      const kind = kindOf(params);
      try {
        const result = rollbackDocument(kind, config.resumeDir, fileOf(body), String(body.hash ?? ""));
        return { ...result, [contentKeyOf(kind)]: result.content };
      } catch (error) {
        throw new HttpError(400, (error as Error).message);
      }
    },
  },
  {
    /**
     * 放弃改动：把工作区退回 HEAD 那一版。
     *
     * 这是「模型直接改文件、服务器不做任何校验」的逃生口 —— 改坏了就一键回到上次保存的样子。
     * 与 rollback 的区别：那个回到历史面板里挑的某一版，这个只回 HEAD。
     */
    method: "POST",
    pattern: `${PATTERN.document}/discard`,
    handler: ({ params, body }) => {
      const kind = kindOf(params);
      try {
        const result = discardDocument(kind, config.resumeDir, fileOf(body));
        return { ...result, [contentKeyOf(kind)]: result.content };
      } catch (error) {
        throw new HttpError(400, (error as Error).message);
      }
    },
  },
];

/** 简历专属：自我介绍不导 PDF，也没有导出目录 */
const resumeOnly: Route[] = [
  {
    /**
     * 简历里的图片（照片）：手机端 HTML 预览靠它显示。
     *
     * 预览是把简历 HTML 塞进 iframe，而 iframe 里没有「简历目录」这个概念，
     * `<img src="photo.jpg">` 这样的相对路径会落到站点根上 —— 前端把 src 换成这个接口。
     */
    method: "GET",
    pattern: PATTERN.documentAsset,
    raw: true,
    handler: ({ params, query, response }) => {
      if (kindOf(params) !== "resume") throw new HttpError(404, "只有简历有图片资源");
      const file = resolverOf("resume").resolve(config.resumeDir, String(query.get("file") ?? ""));
      if (!file) throw new HttpError(404, "没有这份简历");
      // 图片只能来自这份简历的同目录：名字里带 .. 或绝对路径一律拒绝
      const asset = insideDirectory(path.dirname(file.path), String(query.get("name") ?? ""));
      if (!asset) throw new HttpError(404, "找不到这张图片");
      const bytes = fs.readFileSync(asset);
      response.writeHead(200, {
        "Content-Type": IMAGE_MIME[path.extname(asset).toLowerCase()] ?? "application/octet-stream",
        "Content-Length": bytes.length,
        // 照片跟着简历改，短缓存够用，换了图不用强刷
        "Cache-Control": "private, max-age=60",
      });
      response.end(bytes);
    },
  },
  {
    /** 预览与导出走同一条渲染：预览把 PDF 字节直接回给前端显示 */
    method: "POST",
    pattern: PATTERN.documentPdf,
    raw: true,
    handler: async ({ body, response }) => {
      const bytes = await renderResumePdf(body);
      if (body.keepForExport) response.setHeader("X-Preview-Id", rememberPreview(fileOf(body), body.html, bytes));
      response.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": bytes.length, "Cache-Control": "no-store" });
      response.end(bytes);
    },
  },
  {
    /**
     * 手机端下载：直接回 PDF 附件，交给浏览器的下载管理。
     * 手机上没法把文件写进「导出目录」，也不需要，浏览器自己会落到下载目录。
     */
    method: "POST",
    pattern: PATTERN.documentDownload,
    raw: true,
    handler: async ({ body, response }) => {
      // 文件只用来拿默认文件名和定位图片；找不到也不该拦住下载
      const file = resolverOf("resume").resolve(config.resumeDir, fileOf(body));
      const bytes = await renderResumePdf(body);
      const name = pdfFileName(body.name, file?.name ?? "简历");
      // 文件名可能带中文：filename* 给现代浏览器，filename 用 ASCII 兜底
      const fallback = name.replace(/[^\x20-\x7E]/g, "_").replace(/"/g, "'");
      response.writeHead(200, {
        "Content-Type": "application/pdf",
        "Content-Length": bytes.length,
        "Content-Disposition": `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        "Cache-Control": "no-store",
      });
      response.end(bytes);
    },
  },
  {
    method: "POST",
    pattern: PATTERN.documentExportDir,
    handler: ({ body }) => ({
      exportDir: setDirectory(body.dir, "INTERVIEW_RESUME_EXPORT_DIR", (dir) => { config.resumeExportDir = dir; }, "导出目录"),
    }),
  },
  {
    method: "POST",
    pattern: PATTERN.documentExport,
    handler: async ({ body }) => {
      const html = String(body.html ?? "");
      if (!html.trim()) throw new HttpError(400, "简历内容不能为空");
      const file = resolverOf("resume").resolve(config.resumeDir, fileOf(body));
      if (!file) throw new HttpError(400, "没有这份简历");
      const name = pdfFileName(body.name, file.name);
      const out = path.join(config.resumeExportDir, name);
      if (body.previewId) {
        const bytes = previewBytes(body.previewId, fileOf(body), html);
        if (!bytes) throw new HttpError(409, "预览已过期，请刷新预览后再导出");
        savePreview(out, bytes);
      } else {
        await htmlToPdf({ browser: config.browserPath, html, outPath: out, sourceFile: file.path });
      }
      return { path: out, name, bytes: fs.statSync(out).size };
    },
  },
];

export default [...shared, ...resumeOnly] as Route[];

/** 简历里的图片只可能是这几种位图，其余按二进制回 */
const IMAGE_MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

/** 把相对图片名解析到 dir 内；越界（`..`、绝对路径）或不是文件都返回 null */
function insideDirectory(dir: string, name: string): string | null {
  if (!name) return null;
  const full = path.resolve(dir, name);
  const relative = path.relative(dir, full);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return fs.existsSync(full) && fs.statSync(full).isFile() ? full : null;
}

/** 预览与下载共用一次排版：把编辑器里的 HTML 渲染成 PDF 字节，临时文件读完即删 */
async function renderResumePdf(body: any): Promise<Buffer> {
  const html = String(body.html ?? "");
  if (!html.trim()) throw new HttpError(400, "简历内容不能为空");
  const out = path.join(os.tmpdir(), `resume-preview-${randomUUID()}.pdf`);
  // 渲染的是编辑器里还没保存的 HTML，但图片仍在简历目录里，得靠这份文件定位基准目录
  const source = resolverOf("resume").resolve(config.resumeDir, fileOf(body));
  try {
    await htmlToPdf({ browser: config.browserPath, html, outPath: out, sourceFile: source?.path });
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(out, { force: true });
  }
}
