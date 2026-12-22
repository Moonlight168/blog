import fs from "node:fs";
import path from "node:path";

import { HttpError, type Route } from "./router.ts";
import { API } from "../../shared/routes.ts";
import { config } from "../infra/config/index.ts";
import { personDir } from "../modules/document/index.ts";
import type { ProjectNote, ProjectNotesPayload } from "../../shared/types.ts";

const PREP_SUBDIR = "面试准备";
const PROJECTS_FILE = "我的项目.json";

/** 复习页内容在私有简历目录里，按人目录定位，换人只改配置 */
export function projectsFilePath(resumeDir: string): string {
  return path.join(resumeDir, personDir(resumeDir), PREP_SUBDIR, PROJECTS_FILE);
}

export function readProjects(resumeDir: string): ProjectNotesPayload {
  const file = projectsFilePath(resumeDir);
  let raw: string;
  try { raw = fs.readFileSync(file, "utf8"); }
  catch { throw new HttpError(404, "还没有项目内容，请先添加「面试准备/我的项目.json」"); }

  let parsed: { projects?: unknown };
  try { parsed = JSON.parse(raw) as { projects?: unknown }; }
  catch { throw new HttpError(500, "我的项目.json 不是合法的 JSON"); }
  if (!Array.isArray(parsed.projects)) throw new HttpError(500, "我的项目.json 缺少 projects 列表");

  return {
    projects: parsed.projects as ProjectNote[],
    updatedAt: fs.statSync(file).mtime.toISOString(),
  };
}

export default [
  { method: "GET", pattern: API.projects, handler: () => readProjects(config.resumeDir) },
] as Route[];
