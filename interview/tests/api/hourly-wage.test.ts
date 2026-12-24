import { serveRoutes } from "../helpers/api-fixture.ts";
import { DatabaseSync } from "../helpers/memory-database.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { API } from "../../shared/routes.ts";

const { default: routes } = await import("../../server/api/hourly-wage.ts");

interface JobRow {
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
          monthly_salary: Number(args[1]),
          work_days: Number(args[2]),
          daily_work_hours: Number(args[3]),
          commute_minutes: Number(args[4]),
          lunch_minutes: Number(args[5]),
          note: String(args[6]),
          created_at: String(args[7]),
          updated_at: String(args[8]),
        });
        return { lastInsertRowid: id, changes: 1 };
      } };
    }
    if (sql.startsWith("UPDATE hourly_wage_jobs SET")) {
      return { run: (...args) => {
        const id = Number(args[8]);
        const row = rows.find((item) => item.id === id);
        if (!row) return { changes: 0 };
        Object.assign(row, {
          name: String(args[0]),
          monthly_salary: Number(args[1]),
          work_days: Number(args[2]),
          daily_work_hours: Number(args[3]),
          commute_minutes: Number(args[4]),
          lunch_minutes: Number(args[5]),
          note: String(args[6]),
          updated_at: String(args[7]),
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
  monthlySalary: 8800,
  workDays: 22,
  dailyWorkHours: 8,
  commuteMinutes: 60,
  lunchMinutes: 60,
  note: "2026 暑期实习",
};

test("时薪岗位接口：新增、读取、修改、删除", async (t) => {
  stubJobs();
  const base = await serveRoutes(t, routes);
  const headers = { "Content-Type": "application/json" };

  const created = await fetch(`${base}${API.hourlyWages}`, { method: "POST", headers, body: JSON.stringify(PAYLOAD) });
  assert.equal(created.status, 201);
  const job = await created.json() as { id: number; name: string; monthlySalary: number; note: string };
  assert.equal(job.id, 1);
  assert.equal(job.name, "星辰科技 · Java 实习生");
  assert.equal(job.monthlySalary, 8800);
  assert.equal(job.note, "2026 暑期实习");

  const listed = await (await fetch(`${base}${API.hourlyWages}`)).json() as Array<{ id: number }>;
  assert.deepEqual(listed.map((item) => item.id), [1]);

  const updated = await fetch(`${base}${API.hourlyWage(1)}`, {
    method: "PUT", headers, body: JSON.stringify({ ...PAYLOAD, monthlySalary: 9900 }),
  });
  assert.equal(updated.status, 200);
  const updatedJob = await updated.json() as { monthlySalary: number; name: string };
  assert.equal(updatedJob.monthlySalary, 9900);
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

  const badNumber = await fetch(`${base}${API.hourlyWages}`, {
    method: "POST", headers, body: JSON.stringify({ ...PAYLOAD, monthlySalary: 0 }),
  });
  assert.equal(badNumber.status, 400);
  assert.match((await badNumber.json() as { error: string }).error, /月薪/);

  const badId = await fetch(`${base}${API.hourlyWage(Number.NaN)}`, { method: "DELETE" });
  assert.equal(badId.status, 400);
  assert.match((await badId.json() as { error: string }).error, /编号/);
});