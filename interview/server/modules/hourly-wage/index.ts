/**
 * 时薪计算器：保存历史就业的岗位（公司 / 岗位、薪资、工作天数、上下班时间、单程通勤、午休）。
 *
 * 只落原始输入，表面时薪与实际时薪都按 shared/hourly-wage.ts 的同一套公式实时计算。
 * 每日工时由「下班 − 上班 − 午休」得出，不包含午休。
 * 模块不依赖 HTTP：参数不合法抛 HourlyWageInputError，记录不存在抛 HourlyWageNotFoundError，
 * 由 api/ 层翻译成对应状态码。
 */

import { asRow, asRows, type Db } from "../../db/index.ts";
import {
  DAY_MINUTES,
  workSpanMinutes,
  type HourlyWageInput,
  type HourlyWageJob,
  type SalaryPeriod,
} from "../../../shared/hourly-wage.ts";

export class HourlyWageInputError extends Error {}
export class HourlyWageNotFoundError extends Error {}

interface HourlyWageJobRow {
  id: number;
  name: string;
  salary_period: string;
  salary_amount: number;
  work_days: number;
  work_start_minutes: number;
  work_end_minutes: number;
  commute_one_way_minutes: number;
  lunch_minutes: number;
  note: string;
  created_at: string;
  updated_at: string;
}

const LIMITS = {
  nameLength: 60,
  noteLength: 200,
  salaryAmount: 1_000_000,
  workDays: 31,
  commuteOneWayMinutes: 360,
  lunchMinutes: 720,
} as const;

function toNumber(value: unknown): number {
  if (typeof value === "number") return value;
  const text = String(value ?? "").trim();
  return text ? Number(text) : Number.NaN;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function checkRange(value: number, min: number, max: number, label: string, unit: string): number {
  if (!Number.isFinite(value)) throw new HourlyWageInputError(`${label}要填数字`);
  if (value < min || value > max) {
    throw new HourlyWageInputError(`${label}要在 ${min}${unit} 到 ${max}${unit} 之间`);
  }
  return value;
}

function checkClock(value: unknown, label: string): number {
  const minutes = toNumber(value);
  if (!Number.isInteger(minutes) || minutes < 0 || minutes >= DAY_MINUTES) {
    throw new HourlyWageInputError(`${label}不合法，需要 00:00 到 23:59 之间的时间`);
  }
  return minutes;
}

/** 校验并规整一份岗位输入；前端传来的数字可能是字符串，这里统一转成数值 */
export function parseHourlyWageInput(raw: unknown): HourlyWageInput {
  const body = (raw ?? {}) as Record<string, unknown>;
  const name = String(body.name ?? "").trim();
  if (!name) throw new HourlyWageInputError("请填写岗位名称");
  if (name.length > LIMITS.nameLength) {
    throw new HourlyWageInputError(`岗位名称不能超过 ${LIMITS.nameLength} 个字`);
  }

  const note = String(body.note ?? "").trim();
  if (note.length > LIMITS.noteLength) {
    throw new HourlyWageInputError(`备注不能超过 ${LIMITS.noteLength} 个字`);
  }

  const period = body.salaryPeriod;
  if (period !== "month" && period !== "day") {
    throw new HourlyWageInputError("薪资要选按月或按天");
  }
  const salaryPeriod: SalaryPeriod = period;

  const workStartMinutes = checkClock(body.workStartMinutes, "上班时间");
  const workEndMinutes = checkClock(body.workEndMinutes, "下班时间");
  const lunchMinutes = round2(checkRange(toNumber(body.lunchMinutes), 0, LIMITS.lunchMinutes, "每日午休", " 分钟"));

  const span = workSpanMinutes(workStartMinutes, workEndMinutes);
  if (span <= 0) throw new HourlyWageInputError("下班时间要晚于上班时间");
  if (lunchMinutes >= span) throw new HourlyWageInputError("午休时长不能大于等于在岗时长");

  return {
    name,
    note,
    salaryPeriod,
    salaryAmount: round2(checkRange(toNumber(body.salaryAmount), 0.01, LIMITS.salaryAmount, "薪资", " 元")),
    workDays: round2(checkRange(toNumber(body.workDays), 1, LIMITS.workDays, "每月工作天数", " 天")),
    workStartMinutes,
    workEndMinutes,
    commuteOneWayMinutes: round2(checkRange(toNumber(body.commuteOneWayMinutes), 0, LIMITS.commuteOneWayMinutes, "单程通勤", " 分钟")),
    lunchMinutes,
  };
}

function rowToJob(row: HourlyWageJobRow): HourlyWageJob {
  return {
    id: Number(row.id),
    name: row.name,
    salaryPeriod: row.salary_period === "day" ? "day" : "month",
    salaryAmount: Number(row.salary_amount),
    workDays: Number(row.work_days),
    workStartMinutes: Number(row.work_start_minutes),
    workEndMinutes: Number(row.work_end_minutes),
    commuteOneWayMinutes: Number(row.commute_one_way_minutes),
    lunchMinutes: Number(row.lunch_minutes),
    note: row.note ?? "",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listHourlyWageJobs(db: Db): HourlyWageJob[] {
  return asRows<HourlyWageJobRow>(db.prepare("SELECT * FROM hourly_wage_jobs ORDER BY id DESC").all()).map(rowToJob);
}

export function createHourlyWageJob(db: Db, raw: unknown): HourlyWageJob {
  const input = parseHourlyWageInput(raw);
  const now = new Date().toISOString();
  const result = db.prepare(`INSERT INTO hourly_wage_jobs
    (name,salary_period,salary_amount,work_days,work_start_minutes,work_end_minutes,
     commute_one_way_minutes,lunch_minutes,note,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    .run(input.name, input.salaryPeriod, input.salaryAmount, input.workDays,
      input.workStartMinutes, input.workEndMinutes, input.commuteOneWayMinutes,
      input.lunchMinutes, input.note, now, now);
  return { id: Number(result.lastInsertRowid), ...input, createdAt: now, updatedAt: now };
}

export function updateHourlyWageJob(db: Db, id: number, raw: unknown): HourlyWageJob {
  const existing = asRow<HourlyWageJobRow>(db.prepare("SELECT * FROM hourly_wage_jobs WHERE id=?").get(id));
  if (!existing) throw new HourlyWageNotFoundError("岗位记录不存在");
  const input = parseHourlyWageInput(raw);
  const now = new Date().toISOString();
  db.prepare(`UPDATE hourly_wage_jobs SET name=?,salary_period=?,salary_amount=?,work_days=?,
    work_start_minutes=?,work_end_minutes=?,commute_one_way_minutes=?,lunch_minutes=?,note=?,updated_at=? WHERE id=?`)
    .run(input.name, input.salaryPeriod, input.salaryAmount, input.workDays,
      input.workStartMinutes, input.workEndMinutes, input.commuteOneWayMinutes,
      input.lunchMinutes, input.note, now, id);
  return { id, ...input, createdAt: existing.created_at, updatedAt: now };
}

export function deleteHourlyWageJob(db: Db, id: number): boolean {
  const result = db.prepare("DELETE FROM hourly_wage_jobs WHERE id=?").run(id);
  return Number(result.changes) > 0;
}