import type { Route } from "./router.ts";

import documents from "./documents.ts";
import hourlyWage from "./hourly-wage.ts";
import interviews from "./interviews.ts";
import projects from "./projects.ts";
import questions from "./questions.ts";
import resumes from "./resumes.ts";
import settings from "./settings.ts";
import speech from "./speech.ts";

/** 全部路由表。一个资源一张；带 `:kind` 的条目展开成两种文档。 */
export const routes: Route[] = [
  ...settings,
  ...resumes,
  ...projects,
  ...hourlyWage,
  ...speech,
  ...documents,
  ...interviews,
  ...questions,
];
