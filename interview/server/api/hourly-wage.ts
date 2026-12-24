import { HttpError, type Route } from "./router.ts";
import { API, PATTERN } from "../../shared/routes.ts";
import { db } from "../context.ts";
import {
  HourlyWageInputError,
  HourlyWageNotFoundError,
  createHourlyWageJob,
  deleteHourlyWageJob,
  listHourlyWageJobs,
  updateHourlyWageJob,
} from "../modules/hourly-wage/index.ts";

function parseId(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, "岗位记录编号不合法");
  return id;
}

/** 把业务模块的异常翻译成 HTTP 状态码：参数不合法 400，记录不存在 404 */
function translate<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof HourlyWageInputError) throw new HttpError(400, error.message);
    if (error instanceof HourlyWageNotFoundError) throw new HttpError(404, error.message);
    throw error;
  }
}

export default [
  { method: "GET", pattern: API.hourlyWages, handler: () => listHourlyWageJobs(db) },
  {
    method: "POST",
    pattern: API.hourlyWages,
    status: 201,
    handler: ({ body }) => translate(() => createHourlyWageJob(db, body)),
  },
  {
    method: "PUT",
    pattern: PATTERN.hourlyWage,
    handler: ({ params, body }) => translate(() => updateHourlyWageJob(db, parseId(params.id), body)),
  },
  {
    method: "DELETE",
    pattern: PATTERN.hourlyWage,
    handler: ({ params }) => {
      const id = parseId(params.id);
      if (!translate(() => deleteHourlyWageJob(db, id))) throw new HttpError(404, "岗位记录不存在");
      return { ok: true };
    },
  },
] as Route[];