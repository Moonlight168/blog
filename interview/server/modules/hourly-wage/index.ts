/**
 * 时薪计算器：保存历史就业的岗位（公司 / 岗位、月薪、工作天数、每日工时、通勤、午休）。
 *
 * 只落原始输入，表面时薪与实际时薪都按 shared/hourly-wage.ts 的同一套公式实时计算。
 * 模块不依赖 HTTP：参数不合法抛 HourlyWageInputError，记录不存在抛 HourlyWageNotFoundError，
 * 由 api/ 层翻译成对应状态码。
 */

import { asRow, asRows, type Db } from "../../db/index.ts";
import type { HourlyWageInput, HourlyWageJob } from "../../../shared/hourly-wage.ts";

export class HourlyWageInputError extends Error {}
export class HourlyWageNotFoundError extends Error {}

interface HourlyWageJobRow {
  id: number;
  name: string;
  monthly_salary: number;
  work_days: number;
  daily_work_hours: number;
  commute_minutes: number;
  lunch_minutes: number;
  note: string;
  created_at: string;
  updated_at: string;
}

const LIMITS = {
  nameLength: 60,
  noteLength: 200,
  monthlySalary: 1_000_000,
  workDays: 31,
  dailyWorkHours: 24,
  minutes: 720,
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

  return {
    name,
    note,
    monthlySalary: round2(checkRange(toNumber(body.monthlySalary), 0.01, LIMITS.monthlySalary, "月薪", " 元")),
    workDays: round2(checkRange(toNumber(body.workDays), 1, LIMITS.workDays, "每月工作天数", " 天")),
    dailyWorkHours: round2(checkRange(toNumber(body.dailyWorkHours), 0.5, LIMITS.dailyWorkHours, "每日工作时长", " 小时")),
    commuteMinutes: round2(checkRange(toNumber(body.commuteMinutes), 0, LIMITS.minutes, "每日往返通勤", " 分钟")),
    lunchMinutes: round2(checkRange(toNumber(body.lunchMinutes), 0, LIMITS.minutes, "每日午休", " 分钟")),
  };
}

function rowToJob(row: HourlyWageJobRow): HourlyWageJob {
  return {
    id: Number(row.id),
    name: row.name,
    monthlySalary: Number(row.monthly_salary),
    workDays: Number(row.work_days),
    dailyWorkHours: Number(row.daily_work_hours),
    commuteMinutes: Number(row.commute_minutes),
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
    (name,monthly_salary,work_days,daily_work_hours,commute_minutes,lunch_minutes,note,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?)`)
    .run(input.name, input.monthlySalary, input.workDays, input.dailyWorkHours,
      input.commuteMinutes, input.lunchMinutes, input.note, now, now);
  return { id: Number(result.lastInsertRowid), ...input, createdAt: now, updatedAt: now };
}

export function updateHourlyWageJob(db: Db, id: number, raw: unknown): HourlyWageJob {
  const existing = asRow<HourlyWageJobRow>(db.prepare("SELECT * FROM hourly_wage_jobs WHERE id=?").get(id));
  if (!existing) throw new HourlyWageNotFoundError("岗位记录不存在");
  const input = parseHourlyWageInput(raw);
  const now = new Date().toISOString();
  db.prepare(`UPDATE hourly_wage_jobs SET name=?,monthly_salary=?,work_days=?,daily_work_hours=?,
    commute_minutes=?,lunch_minutes=?,note=?,updated_at=? WHERE id=?`)
    .run(input.name, input.monthlySalary, input.workDays, input.dailyWorkHours,
      input.commuteMinutes, input.lunchMinutes, input.note, now, id);
  return { id, ...input, createdAt: existing.created_at, updatedAt: now };
}

export function deleteHourlyWageJob(db: Db, id: number): boolean {
  const result = db.prepare("DELETE FROM hourly_wage_jobs WHERE id=?").run(id);
  return Number(result.changes) > 0;
}