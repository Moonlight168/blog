import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { compile, createSSRApp } from "vue";
import { renderToString } from "vue/server-renderer";

import {
  SALARY_PERIOD_OPTIONS,
  TIME_OPTIONS,
  WORK_SCHEDULES,
  calculateHourlyWage,
  formatClock,
  formatDurationLabel,
  type HourlyWageJob,
} from "../../shared/hourly-wage.ts";

const sharedBindings = {
  salaryPeriodOptions: SALARY_PERIOD_OPTIONS,
  scheduleOptions: WORK_SCHEDULES,
  timeOptions: TIME_OPTIONS,
  sortOptions: [
    { key: "actual", label: "实际时薪" },
    { key: "nominal", label: "表面时薪" },
  ],
  formatClock,
  loadJobs() {}, saveJob() {}, resetForm() {}, startEdit() {}, cancelEdit() {}, removeJob() {},
  pickSchedule() {}, markCustom() {}, pickSalaryPeriod() {},
  money: (value: number) => `¥${value.toFixed(2)}`,
  hours: (value: number) => `${value.toFixed(1)} 小时`,
  minutesLabel: formatDurationLabel,
  percent: (value: number) => `${value.toFixed(1)}%`,
};

test("时薪计算器展示月/日薪切换、上下班时间范围、单程通勤口径、休息制度和已保存的历史岗位", async () => {
  const source = fs.readFileSync(new URL("../../web/pages/HourlyWage.vue", import.meta.url), "utf8");
  const template = source.match(/<template>([\s\S]*)<\/template>/)?.[1];
  assert.ok(template, "应当能截出页面模板");

  const job: HourlyWageJob = {
    id: 1, name: "星辰科技 · Java 实习生", salaryPeriod: "month", salaryAmount: 8800, workDays: 22,
    workStartMinutes: 540, workEndMinutes: 1080, commuteOneWayMinutes: 30, lunchMinutes: 60, note: "2026 暑期实习",
    createdAt: "2026-12-25T00:00:00.000Z", updatedAt: "2026-12-25T00:00:00.000Z",
  };
  const breakdown = calculateHourlyWage(job);

  const app = createSSRApp({
    render: compile(template),
    setup: () => ({
      ...sharedBindings,
      form: {
        name: job.name, salaryPeriod: "month", salaryAmount: "8800", workDays: "22",
        workStartMinutes: 540, workEndMinutes: 1080, commuteOneWayMinutes: "30", lunchMinutes: "60", note: job.note,
      },
      netWorkLabel: "扣除午休后工作 8.0 小时",
      sortKey: "actual",
      schedule: "double",
      jobs: [job],
      jobCards: [{ job, breakdown, schedule: "双休" }],
      bestJobId: null,
      loading: false,
      listError: "",
      saving: false,
      formError: "",
      editingId: null,
      draft: job,
      preview: breakdown,
      segments: { work: 80, commute: 10, lunch: 10 },
    }),
  });
  const html = await renderToString(app);

  assert.match(html, /时薪计算器/);
  assert.match(html, /表面时薪/);
  assert.match(html, /实际时薪/);
  // 薪资可选月薪或日薪
  assert.match(html, /月薪/);
  assert.match(html, /日薪/);
  assert.match(html, /元 \/ 月/);
  // 数字输入不靠浏览器原生 step/min 校验拦住，像日薪 150 这类正常金额都能直接保存
  assert.match(html, /novalidate/);
  assert.doesNotMatch(html, /step="100"/);
  // 通勤按单程输入，结果里显示往返（30 × 2 = 60 分钟）
  assert.match(html, /单程通勤/);
  assert.match(html, /每日工时 \+ 单程通勤 × 2 \+ 午休/);
  assert.match(html, /通勤 1 小时/);
  // 单程通勤 / 午休满 60 分钟时展示为小时
  assert.match(html, /午休 1 小时/);
  // 每日工时用上下班时间范围表达，不含午休：09:00–18:00 扣午休 60 分钟 → 8 小时
  assert.match(html, /每日工时不包含午休：下班时间 − 上班时间 − 午休 = 净工时/);
  assert.match(html, /扣除午休后工作 8\.0 小时/);
  assert.match(html, /<option value="540"[^>]*>09:00<\/option>/);
  assert.match(html, /<option value="1080"[^>]*>18:00<\/option>/);
  assert.match(html, /09:00–18:00/);
  // 休息制度：双休 / 大小周 / 单休 / 手动
  assert.match(html, /双休/);
  assert.match(html, /大小周/);
  assert.match(html, /单休/);
  assert.match(html, /手动/);
  // 8800 / 22 / 8 = 50，8800 / 22 / (8 + 1 + 1) = 40
  assert.match(html, /¥50\.00/);
  assert.match(html, /¥40\.00/);
  assert.match(html, /-20\.0%/);
  assert.match(html, /每天投入 <strong>10\.0 小时<\/strong>/);
  assert.match(html, /每月 <strong>220\.0 小时<\/strong>/);
  assert.match(html, /星辰科技 · Java 实习生/);
  assert.match(html, /2026 暑期实习/);
  // 历史岗位的薪资、制度、时间、通勤、午休按小标签展示
  assert.match(html, /class="wage-row-params"/);
  assert.match(html, /<em>月薪<\/em>\s*¥8800\.00/);
  assert.match(html, /<em>双休<\/em>22 天\/月/);
  assert.match(html, /<em>单程通勤<\/em>30 分钟/);
  assert.match(html, /<em>午休<\/em>1 小时/);
  // 历史岗位可以按实际时薪 / 表面时薪排序
  assert.match(html, /按实际时薪/);
  assert.match(html, /按表面时薪/);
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
      ...sharedBindings,
      form: {
        name: "", salaryPeriod: "month", salaryAmount: "", workDays: "22",
        workStartMinutes: 540, workEndMinutes: 1080, commuteOneWayMinutes: "30", lunchMinutes: "60", note: "",
      },
      netWorkLabel: "扣除午休后工作 8.0 小时",
      sortKey: "actual",
      schedule: "double",
      jobs: [], jobCards: [], bestJobId: null, loading: false, listError: "", saving: false, formError: "", editingId: null,
      draft: {
        name: "", salaryPeriod: "month", salaryAmount: Number.NaN, workDays: 22,
        workStartMinutes: 540, workEndMinutes: 1080, commuteOneWayMinutes: 30, lunchMinutes: 60, note: "",
      },
      preview: null, segments: null,
    }),
  });
  const html = await renderToString(app);
  assert.match(html, /填入薪资后/);
  assert.match(html, /还没有保存的岗位/);
});