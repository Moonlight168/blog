import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { compile, createSSRApp } from "vue";
import { renderToString } from "vue/server-renderer";

import { calculateHourlyWage, type HourlyWageJob } from "../../shared/hourly-wage.ts";

test("时薪计算器展示表面/实际时薪、两个口径的公式和已保存的历史岗位", async () => {
  const source = fs.readFileSync(new URL("../../web/pages/HourlyWage.vue", import.meta.url), "utf8");
  const template = source.match(/<template>([\s\S]*)<\/template>/)?.[1];
  assert.ok(template, "应当能截出页面模板");

  const job: HourlyWageJob = {
    id: 1, name: "星辰科技 · Java 实习生", monthlySalary: 8800, workDays: 22, dailyWorkHours: 8,
    commuteMinutes: 60, lunchMinutes: 60, note: "2026 暑期实习",
    createdAt: "2026-12-25T00:00:00.000Z", updatedAt: "2026-12-25T00:00:00.000Z",
  };
  const breakdown = calculateHourlyWage(job);

  const app = createSSRApp({
    render: compile(template),
    setup: () => ({
      form: { name: job.name, monthlySalary: "8800", workDays: "22", dailyWorkHours: "8", commuteMinutes: "60", lunchMinutes: "60", note: job.note },
      jobs: [job],
      jobCards: [{ job, breakdown }],
      bestJobId: null,
      loading: false,
      listError: "",
      saving: false,
      formError: "",
      editingId: null,
      draft: job,
      preview: breakdown,
      segments: { work: 80, commute: 10, lunch: 10 },
      loadJobs() {}, saveJob() {}, resetForm() {}, startEdit() {}, cancelEdit() {}, removeJob() {},
      money: (value: number) => `¥${value.toFixed(2)}`,
      hours: (value: number) => `${value.toFixed(1)} 小时`,
      minutesLabel: (value: number) => `${value} 分钟`,
      percent: (value: number) => `${value.toFixed(1)}%`,
    }),
  });
  const html = await renderToString(app);

  assert.match(html, /时薪计算器/);
  assert.match(html, /表面时薪/);
  assert.match(html, /实际时薪/);
  assert.match(html, /每日工时 \+ 往返通勤 \+ 午休/);
  // 8800 / 22 / 8 = 50，8800 / 22 / (8 + 1 + 1) = 40
  assert.match(html, /¥50\.00/);
  assert.match(html, /¥40\.00/);
  assert.match(html, /-20\.0%/);
  assert.match(html, /每月为工作投入 <strong>220\.0 小时<\/strong>/);
  assert.match(html, /星辰科技 · Java 实习生/);
  assert.match(html, /2026 暑期实习/);
  assert.match(html, /编辑/);
  assert.match(html, /删除/);
});

test("没有填好数字时结果区给出提示而不是空白", async () => {
  const source = fs.readFileSync(new URL("../../web/pages/HourlyWage.vue", import.meta.url), "utf8");
  const template = source.match(/<template>([\s\S]*)<\/template>/)?.[1];
  assert.ok(template);
  const app = createSSRApp({
    render: compile(template),
    setup: () => ({
      form: { name: "", monthlySalary: "", workDays: "22", dailyWorkHours: "8", commuteMinutes: "60", lunchMinutes: "60", note: "" },
      jobs: [], jobCards: [], bestJobId: null, loading: false, listError: "", saving: false, formError: "", editingId: null,
      draft: { name: "", monthlySalary: Number.NaN, workDays: 22, dailyWorkHours: 8, commuteMinutes: 60, lunchMinutes: 60, note: "" },
      preview: null, segments: null,
      loadJobs() {}, saveJob() {}, resetForm() {}, startEdit() {}, cancelEdit() {}, removeJob() {},
      money: (value: number) => `¥${value.toFixed(2)}`, hours: (value: number) => `${value.toFixed(1)} 小时`,
      minutesLabel: (value: number) => `${value} 分钟`, percent: (value: number) => `${value.toFixed(1)}%`,
    }),
  });
  const html = await renderToString(app);
  assert.match(html, /填好月薪、每月工作天数和每日工时/);
  assert.match(html, /还没有保存的岗位/);
});