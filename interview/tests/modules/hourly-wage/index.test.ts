import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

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
  monthlySalary: "8800",
  workDays: "22",
  dailyWorkHours: "8",
  commuteMinutes: "60",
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

test("保存、列出、修改、删除岗位记录", (t) => {
  const db = makeDb(t);
  const created = createHourlyWageJob(db, SAMPLE);
  assert.ok(created.id > 0);
  assert.equal(created.name, "星辰科技 · Java 实习生");
  assert.equal(created.monthlySalary, 8800);
  assert.equal(created.workDays, 22);
  assert.equal(created.dailyWorkHours, 8);
  assert.equal(created.commuteMinutes, 60);
  assert.equal(created.lunchMinutes, 60);
  assert.equal(created.note, "2026 暑期");
  assert.ok(!Number.isNaN(Date.parse(created.createdAt)));

  const second = createHourlyWageJob(db, { ...SAMPLE, name: "李四工作室 · 前端实习", monthlySalary: 6000 });
  assert.deepEqual(listHourlyWageJobs(db).map((job) => job.id), [second.id, created.id]);

  const updated = updateHourlyWageJob(db, created.id, { ...SAMPLE, monthlySalary: 9900, commuteMinutes: 30 });
  assert.equal(updated.monthlySalary, 9900);
  assert.equal(updated.commuteMinutes, 30);
  assert.equal(updated.createdAt, created.createdAt);
  assert.equal(listHourlyWageJobs(db).find((job) => job.id === created.id)?.monthlySalary, 9900);

  assert.equal(deleteHourlyWageJob(db, second.id), true);
  assert.equal(deleteHourlyWageJob(db, second.id), false);
  assert.deepEqual(listHourlyWageJobs(db).map((job) => job.id), [created.id]);
});

test("输入不合法时抛出可读的业务错误", () => {
  assert.throws(() => parseHourlyWageInput({ ...SAMPLE, name: "   " }), /请填写岗位名称/);
  assert.throws(() => parseHourlyWageInput({ ...SAMPLE, monthlySalary: 0 }), /月薪/);
  assert.throws(() => parseHourlyWageInput({ ...SAMPLE, workDays: 40 }), /每月工作天数/);
  assert.throws(() => parseHourlyWageInput({ ...SAMPLE, dailyWorkHours: "" }), /每日工作时长要填数字/);
  assert.throws(() => parseHourlyWageInput({ ...SAMPLE, commuteMinutes: -1 }), /每日往返通勤/);
  assert.throws(() => parseHourlyWageInput({ ...SAMPLE, note: "字".repeat(201) }), /备注不能超过/);
  assert.throws(() => parseHourlyWageInput({ ...SAMPLE, monthlySalary: 0 }), HourlyWageInputError);
});

test("修改不存在的记录抛 HourlyWageNotFoundError", (t) => {
  const db = makeDb(t);
  assert.throws(() => updateHourlyWageJob(db, 999, SAMPLE), HourlyWageNotFoundError);
});