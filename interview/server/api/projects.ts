import fs from "node:fs";
import path from "node:path";

import { HttpError, type Route } from "./router.ts";
import { API } from "../../shared/routes.ts";
import { config } from "../infra/config/index.ts";
import { listResumeGroups, personDir } from "../modules/document/index.ts";
import { readResumeProjects } from "../modules/document/resume.ts";
import type { ProjectDocSection, ProjectNote, ProjectNotesPayload, ProjectResumeExcerpt } from "../../shared/types.ts";

const PREP_SUBDIR = "面试准备";
const PROJECTS_FILE = "我的项目.json";

function withProjectDetailLinks(resume: ProjectResumeExcerpt, sections: ProjectDocSection[] = []): ProjectResumeExcerpt {
  const targets = new Map<string, string>();
  for (const { features } of sections) {
    for (const { id, resumeTopic } of features) {
      if (id && resumeTopic) targets.set(resumeTopic, id);
    }
  }
  const detailLinks = Object.fromEntries(resume.responsibilities.flatMap((item) => {
    const target = targets.get(item.split(/[：:]/u, 1)[0].trim());
    return target ? [[item, target]] : [];
  }));
  return { ...resume, ...(Object.keys(detailLinks).length ? { detailLinks } : {}) };
}

export function readProjects(resumeDir: string): ProjectNotesPayload {
  const person = personDir(resumeDir);
  const file = path.join(resumeDir, person, PREP_SUBDIR, PROJECTS_FILE);
  let raw: string;
  try { raw = fs.readFileSync(file, "utf8"); }
  catch { throw new HttpError(404, "还没有项目内容，请先添加「面试准备/我的项目.json」"); }

  let parsed: { projects?: unknown };
  try { parsed = JSON.parse(raw) as { projects?: unknown }; }
  catch { throw new HttpError(500, "我的项目.json 不是合法的 JSON"); }
  if (!Array.isArray(parsed.projects)) throw new HttpError(500, "我的项目.json 缺少 projects 列表");

  const resumeFile = listResumeGroups(resumeDir).find((group) => group.id === person)?.resumes[0];
  const resumeProjects = resumeFile ? readResumeProjects(resumeFile.path) : [];
  const projectName = (name: string) => name.split(/[（(]/u)[0].trim().toLowerCase();

  return {
    projects: (parsed.projects as ProjectNote[]).map(({ id, name, shortName, summary, sections, sources }) => {
      const names = [name, shortName].filter(Boolean).map(projectName);
      const matches = resumeProjects.filter((project) => names.includes(projectName(project.title)));
      const resume = matches.length === 1
        ? withProjectDetailLinks({
            description: matches[0].description,
            responsibilities: matches[0].responsibilities,
          }, sections)
        : undefined;
      return { id, name, shortName, summary, sections, sources, resume };
    }),
    updatedAt: fs.statSync(file).mtime.toISOString(),
  };
}

export default [
  { method: "GET", pattern: API.projects, handler: () => readProjects(config.resumeDir) },
] as Route[];
