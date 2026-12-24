import { serveRoutes } from "../helpers/api-fixture.ts";
import { DatabaseSync } from "../helpers/memory-database.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { API } from "../../shared/routes.ts";

const { default: routes } = await import("../../server/api/hourly-wage.ts");

interface JobRow {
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

/** 把内存里的数组当成 hourly_wage_jobs 表，SQL 形状与模块里的语句一一对应 */
function stubJobs(initial: JobRow[] = []) {
  let rows = [...initial];
  let nextId = Math.max(0, ...rows.map((row) => row.id)) + 1;
  DatabaseSync.statement = (sql) => {
    if (sql.startsWith("SELECT * FROM hourly_wage_jobs ORDER BY id DESC")) {
      return { all: () => [...rows].sort((a, b) => b.id - a.id) };
    }
    if (sql.startsWith("SELECT * FROM hourly_wage_jobs WHERE id=?")) {
      return { get: (id) => rows.find((row) => row.id === Number(id)) };
    }
    if (sql.startsWith("INSERT INTO hourly_wage_jobs")) {
      return { run: (...args) => {
        const id = nextId++;
        rows.push({
          id,
          name: String(args[0]),
          salary_period: String(args[1]),
          salary_amount: Number(args[2]),
          work_days: Number(args[3]),
          work_start_minutes: Number(args[4]),
          work_end_minutes: Number(args[5]),
          commute_one_way_minutes: Number(args[6]),
          lunch_minutes: Number(args[7]),
          note: String(args[8]),
          created_at: String(args[9]),
          updated_at: String(args[10]),
        });
        return { lastInsertRowid: id, changes: 1 };
      } };
    }
    if (sql.startsWith("UPDATE hourly_wage_jobs SET")) {
      return { run: (...args) => {
        const id = Number(args[10]);
        const row = rows.find((item) => item.id === id);
        if (!row) return { changes: 0 };
        Object.assign(row, {
          name: String(args[0]),
          salary_period: String(args[1]),
          salary_amount: Number(args[2]),
          work_days: Number(args[3]),
          work_start_minutes: Number(args[4]),
          work_end_minutes: Number(args[5]),
          commute_one_way_minutes: Number(args[6]),
          lunch_minutes: Number(args[7]),
          note: String(args[8]),
          updated_at: String(args[9]),
        });
        return { changes: 1 };
      } };
    }
    if (sql.startsWith("DELETE FROM hourly_wage_jobs WHERE id=?")) {
      return { run: (id) => {
        const before = rows.length;
        rows = rows.filter((row) => row.id !== Number(id));
        return { changes: before - rows.length };
      } };
    }
    throw new Error(`未预期的查询：${sql}`);
  };
  return { get rows() { return rows; } };
}

const PAYLOAD = {
  name: "星辰科技 · Java 实习生",
  salaryPeriod: "month",
  salaryAmount: 8800,
  workDays: 22,
  workStartMinutes: 540,
  workEndMinutes: 1080,
  commuteOneWayMinutes: 30,
  lunchMinutes: 60,
  note: "2026 暑期实习",
};

test("时薪岗位接口：新增（月薪/日薪）、读取、修改、删除", async (t) => {
  stubJobs();
  const base = await serveRoutes(t, routes);
  const headers = { "Content-Type": "application/json" };

  const created = await fetch(`${base}${API.hourlyWages}`, { method: "POST", headers, body: JSON.stringify(PAYLOAD) });
  assert.equal(created.status, 201);
  const job = await created.json() as {
    id: number; name: string; salaryPeriod: string; salaryAmount: number; workStartMinutes: number; workEndMinutes: number;
    commuteOneWayMinutes: number; note: string;
  };
  assert.equal(job.id, 1);
  assert.equal(job.name, "星辰科技 · Java 实习生");
  assert.equal(job.salaryPeriod, "month");
  assert.equal(job.salaryAmount, 8800);
  assert.equal(job.workStartMinutes, 540);
  assert.equal(job.workEndMinutes, 1080);
  assert.equal(job.commuteOneWayMinutes, 30);
  assert.equal(job.note, "2026 暑期实习");

  const listed = await (await fetch(`${base}${API.hourlyWages}`)).json() as Array<{ id: number }>;
  assert.deepEqual(listed.map((item) => item.id), [1]);

  const updated = await fetch(`${base}${API.hourlyWage(1)}`, {
    method: "PUT", headers, body: JSON.stringify({ ...PAYLOAD, salaryPeriod: "day", salaryAmount: 400, workStartMinutes: 510, workEndMinutes: 1140 }),
  });
  assert.equal(updated.status, 200);
  const updatedJob = await updated.json() as { salaryPeriod: string; salaryAmount: number; workStartMinutes: number; workEndMinutes: number; name: string };
  assert.equal(updatedJob.salaryPeriod, "day");
  assert.equal(updatedJob.salaryAmount, 400);
  assert.equal(updatedJob.workStartMinutes, 510);
  assert.equal(updatedJob.workEndMinutes, 1140);
  assert.equal(updatedJob.name, "星辰科技 · Java 实习生");

  const removed = await fetch(`${base}${API.hourlyWage(1)}`, { method: "DELETE" });
  assert.equal(removed.status, 200);
  assert.deepEqual(await (await fetch(`${base}${API.hourlyWages}`)).json(), []);

  const missing = await fetch(`${base}${API.hourlyWage(1)}`, { method: "DELETE" });
  assert.equal(missing.status, 404);
});

test("参数不合法返回 400 并给出可读原因，编号不合法也返回 400", async (t) => {
  stubJobs();
  const base = await serveRoutes(t, routes);
  const headers = { "Content-Type": "application/json" };

  const bad = await fetch(`${base}${API.hourlyWages}`, {
    method: "POST", headers, body: JSON.stringify({ ...PAYLOAD, name: "   " }),
  });
  assert.equal(bad.status, 400);
  assert.match((await bad.json() as { error: string }).error, /岗位名称/);

  const badPeriod = await fetch(`${base}${API.hourlyWages}`, {
    method: "POST", headers, body: JSON.stringify({ ...PAYLOAD, salaryPeriod: "year" }),
  });
  assert.equal(badPeriod.status, 400);
  assert.match((await badPeriod.json() as { error: string }).error, /按月或按天/);

  const badNumber = await fetch(`${base}${API.hourlyWages}`, {
    method: "POST", headers, body: JSON.stringify({ ...PAYLOAD, salaryAmount: 0 }),
  });
  assert.equal(badNumber.status, 400);
  assert.match((await badNumber.json() as { error: string }).error, /薪资/);

  const badHours = await fetch(`${base}${API.hourlyWages}`, {
    method: "POST", headers, body: JSON.stringify({ ...PAYLOAD, workEndMinutes: 540 }),
  });
  assert.equal(badHours.status, 400);
  assert.match((await badHours.json() as { error: string }).error, /下班时间要晚于上班时间/);

  const badId = await fetch(`${base}${API.hourlyWage(Number.NaN)}`, { method: "DELETE" });
  assert.equal(badId.status, 400);
  assert.match((await badId.json() as { error: string }).error, /编号/);
});