import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { openDatabase } from "../../../server/db/index.ts";
import {
  HourlyWageInputError,
  HourlyWageNotFoundError,
  createHourlyWageJob,
  deleteHourlyWageJob,
  listHourlyWageJobs,
  parseHourlyWageInput,
  updateHourlyWageJob,
} from "../../../server/modules/hourly-wage/index.ts";

const SAMPLE = {
  name: " 星辰科技 · Java 实习生 ",
  salaryPeriod: "month",
  salaryAmount: "8800",
  workDays: "22",
  workStartMinutes: 540,
  workEndMinutes: 1080,
  commuteOneWayMinutes: "30",
  lunchMinutes: "60",
  note: " 2026 暑期 ",
};

function makeDb(t: { after: (run: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hourly-wage-"));
  const db = openDatabase(path.join(root, "test.sqlite"));
  // 清理钩子按注册顺序执行：先关连接再删临时目录，否则 Windows 上会 EBUSY
  t.after(() => db.close());
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return db;
}

test("保存、列出、修改、删除岗位记录（含月薪 / 日薪与单程通勤）", (t) => {
  const db = makeDb(t);
  const created = createHourlyWageJob(db, SAMPLE);
  assert.ok(created.id > 0);
  assert.equal(created.name, "星辰科技 · Java 实习生");
  assert.equal(created.salaryPeriod, "month");
  assert.equal(created.salaryAmount, 8800);
  assert.equal(created.workDays, 22);
  assert.equal(created.workStartMinutes, 540);
  assert.equal(created.workEndMinutes, 1080);
  assert.equal(created.commuteOneWayMinutes, 30);
  assert.equal(created.lunchMinutes, 60);
  assert.equal(created.note, "2026 暑期");
  assert.ok(!Number.isNaN(Date.parse(created.createdAt)));

  const second = createHourlyWageJob(db, {
    ...SAMPLE, name: "李四工作室 · 前端实习", salaryPeriod: "day", salaryAmount: 320,
  });
  assert.equal(second.salaryPeriod, "day");
  assert.equal(second.salaryAmount, 320);
  assert.deepEqual(listHourlyWageJobs(db).map((job) => job.id), [second.id, created.id]);

  const updated = updateHourlyWageJob(db, created.id, {
    ...SAMPLE, salaryAmount: 9900, workStartMinutes: 600, workEndMinutes: 1170, commuteOneWayMinutes: 15,
  });
  assert.equal(updated.salaryAmount, 9900);
  assert.equal(updated.workStartMinutes, 600);
  assert.equal(updated.workEndMinutes, 1170);
  assert.equal(updated.commuteOneWayMinutes, 15);
  assert.equal(updated.createdAt, created.createdAt);
  assert.equal(listHourlyWageJobs(db).find((job) => job.id === created.id)?.salaryAmount, 9900);

  assert.equal(deleteHourlyWageJob(db, second.id), true);
  assert.equal(deleteHourlyWageJob(db, second.id), false);
  assert.deepEqual(listHourlyWageJobs(db).map((job) => job.id), [created.id]);
});

test("输入不合法时抛出可读的业务错误", () => {
  assert.throws(() => parseHourlyWageInput({ ...SAMPLE, name: "   " }), /请填写岗位名称/);
  assert.throws(() => parseHourlyWageInput({ ...SAMPLE, salaryPeriod: "year" }), /按月或按天/);
  assert.throws(() => parseHourlyWageInput({ ...SAMPLE, salaryAmount: 0 }), /薪资/);
  assert.throws(() => parseHourlyWageInput({ ...SAMPLE, workDays: 40 }), /每月工作天数/);
  assert.throws(() => parseHourlyWageInput({ ...SAMPLE, workStartMinutes: 1080, workEndMinutes: 1080 }), /下班时间要晚于上班时间/);
  assert.throws(() => parseHourlyWageInput({ ...SAMPLE, workStartMinutes: -30 }), /上班时间/);
  assert.throws(() => parseHourlyWageInput({ ...SAMPLE, workEndMinutes: 1440 }), /下班时间/);
  assert.throws(() => parseHourlyWageInput({ ...SAMPLE, workEndMinutes: "" }), /下班时间不合法/);
  assert.throws(() => parseHourlyWageInput({ ...SAMPLE, workStartMinutes: 540, workEndMinutes: 600, lunchMinutes: 60 }), /午休时长/);
  // 跨天班次合法：22:00 到次日 08:00，在岗 10h，扣午休 1h 后 9h
  const overnight = parseHourlyWageInput({ ...SAMPLE, workStartMinutes: 1320, workEndMinutes: 480 });
  assert.equal(overnight.workStartMinutes, 1320);
  assert.equal(overnight.workEndMinutes, 480);
  assert.throws(() => parseHourlyWageInput({ ...SAMPLE, commuteOneWayMinutes: -1 }), /单程通勤/);
  assert.throws(() => parseHourlyWageInput({ ...SAMPLE, commuteOneWayMinutes: 400 }), /单程通勤/);
  assert.throws(() => parseHourlyWageInput({ ...SAMPLE, note: "字".repeat(201) }), /备注不能超过/);
  assert.throws(() => parseHourlyWageInput({ ...SAMPLE, salaryAmount: 0 }), HourlyWageInputError);
});

test("修改不存在的记录抛 HourlyWageNotFoundError", (t) => {
  const db = makeDb(t);
  assert.throws(() => updateHourlyWageJob(db, 999, SAMPLE), HourlyWageNotFoundError);
});

test("旧版表（月薪 + 往返通勤）打开时原地迁移为薪资周期 / 单程通勤", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hourly-wage-legacy-"));
  const file = path.join(root, "legacy.sqlite");
  const legacy = new DatabaseSync(file);
  legacy.exec(`CREATE TABLE hourly_wage_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
    monthly_salary REAL NOT NULL, work_days REAL NOT NULL,
    daily_work_hours REAL NOT NULL, commute_minutes REAL NOT NULL,
    lunch_minutes REAL NOT NULL, note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  )`);
  legacy.prepare(`INSERT INTO hourly_wage_jobs
    (name,monthly_salary,work_days,daily_work_hours,commute_minutes,lunch_minutes,note,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?)`)
    .run("旧岗位", 8800, 22, 8, 60, 60, "", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
  legacy.close();

  const db = openDatabase(file);
  t.after(() => db.close());
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

  const jobs = listHourlyWageJobs(db);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].salaryPeriod, "month");
  assert.equal(jobs[0].salaryAmount, 8800);
  assert.equal(jobs[0].commuteOneWayMinutes, 30);
  // 旧数据只有净工时 8h 与午休 1h：回填为 09:00 上班、下班 18:00
  assert.equal(jobs[0].workStartMinutes, 540);
  assert.equal(jobs[0].workEndMinutes, 1080);

  // 迁移后的记录可以继续按新口径更新
  const updated = updateHourlyWageJob(db, jobs[0].id, {
    ...SAMPLE, name: "旧岗位", workStartMinutes: 510, workEndMinutes: 1140,
  });
  assert.equal(updated.workStartMinutes, 510);
  assert.equal(updated.workEndMinutes, 1140);

  // 旧的 daily_work_hours 列（NOT NULL 无默认值）已移除，迁移后可以正常新增
  const columns = db.prepare("PRAGMA table_info(hourly_wage_jobs)").all().map((row) => String(row.name));
  assert.ok(!columns.includes("daily_work_hours"));
  const created = createHourlyWageJob(db, { ...SAMPLE, name: "迁移后新增" });
  assert.equal(created.workStartMinutes, 540);
  assert.equal(created.workEndMinutes, 1080);
});