import assert from "node:assert/strict";
import test from "node:test";

import {
  HOURLY_WAGE_DEFAULTS,
  SALARY_PERIOD_OPTIONS,
  TIME_OPTIONS,
  WORK_SCHEDULES,
  calculateHourlyWage,
  calculateNetWorkHours,
  formatClock,
  formatDurationLabel,
  scheduleForWorkDays,
  scheduleLabelForWorkDays,
  workDaysForSchedule,
  workSpanMinutes,
} from "../../shared/hourly-wage.ts";

test("月薪：表面时薪只除净工时，实际时薪加上单程通勤×2和午休", () => {
  // 月薪 8800、22 天 → 日薪 400；09:00–18:00 在岗 9h，午休 1h → 净工时 8h；单程通勤 30 分钟 × 2 = 1h
  const result = calculateHourlyWage({
    salaryPeriod: "month", salaryAmount: 8800, workDays: 22,
    workStartMinutes: 540, workEndMinutes: 1080, commuteOneWayMinutes: 30, lunchMinutes: 60,
  });
  assert.equal(result.dailySalary, 400);
  assert.equal(result.monthlySalary, 8800);
  assert.equal(result.workSpanHours, 9);
  assert.equal(result.dailyWorkHours, 8);
  assert.equal(result.nominalHourly, 50);
  assert.equal(result.dailyCommuteHours, 1);
  assert.equal(result.dailyLunchHours, 1);
  assert.equal(result.dailyExtraHours, 2);
  assert.equal(result.dailyTotalHours, 10);
  assert.equal(result.actualHourly, 40);
  assert.equal(result.hourlyGap, 10);
  assert.equal(result.shrinkPercent, 20);
  assert.equal(result.monthlyWorkHours, 176);
  assert.equal(result.monthlyExtraHours, 44);
  assert.equal(result.monthlyTotalHours, 220);
});

test("日薪：直接按日薪算时薪，月薪 = 日薪 × 每月工作天数", () => {
  const result = calculateHourlyWage({
    salaryPeriod: "day", salaryAmount: 400, workDays: 22,
    workStartMinutes: 540, workEndMinutes: 1080, commuteOneWayMinutes: 30, lunchMinutes: 60,
  });
  assert.equal(result.dailySalary, 400);
  assert.equal(result.monthlySalary, 8800);
  assert.equal(result.nominalHourly, 50);
  assert.equal(result.actualHourly, 40);
  assert.equal(result.shrinkPercent, 20);
});

test("单程通勤按 ×2 计入；没有通勤和午休时实际时薪等于表面时薪", () => {
  const withCommute = calculateHourlyWage({
    salaryPeriod: "month", salaryAmount: 8800, workDays: 22,
    workStartMinutes: 540, workEndMinutes: 1080, commuteOneWayMinutes: 45, lunchMinutes: 0,
  });
  // 没有午休时 09:00–18:00 就是 9h 净工时
  assert.equal(withCommute.dailyWorkHours, 9);
  assert.equal(withCommute.dailyCommuteHours, 1.5);
  assert.equal(withCommute.dailyTotalHours, 10.5);
  assert.ok(Math.abs(withCommute.nominalHourly - 400 / 9) < 0.0001);
  assert.ok(Math.abs(withCommute.actualHourly - 400 / 10.5) < 0.0001);

  const none = calculateHourlyWage({
    salaryPeriod: "month", salaryAmount: 8000, workDays: 20,
    workStartMinutes: 540, workEndMinutes: 1020, commuteOneWayMinutes: 0, lunchMinutes: 0,
  });
  assert.equal(none.dailyWorkHours, 8);
  assert.equal(none.nominalHourly, 50);
  assert.equal(none.actualHourly, 50);
  assert.equal(none.hourlyGap, 0);
  assert.equal(none.shrinkPercent, 0);
  assert.equal(none.dailyTotalHours, 8);
});

test("输入不完整时返回全 0，不出现 NaN", () => {
  const results = [
    calculateHourlyWage({ salaryPeriod: "month", salaryAmount: 0, workDays: 22, workStartMinutes: 540, workEndMinutes: 1080, commuteOneWayMinutes: 30, lunchMinutes: 60 }),
    calculateHourlyWage({ salaryPeriod: "month", salaryAmount: 8000, workDays: 0, workStartMinutes: 540, workEndMinutes: 1080, commuteOneWayMinutes: 30, lunchMinutes: 60 }),
    calculateHourlyWage({ salaryPeriod: "month", salaryAmount: 8000, workDays: 22, workStartMinutes: Number.NaN, workEndMinutes: 1080, commuteOneWayMinutes: 30, lunchMinutes: 60 }),
    // 午休长过在岗时长 → 没有净工时
    calculateHourlyWage({ salaryPeriod: "month", salaryAmount: 8000, workDays: 22, workStartMinutes: 540, workEndMinutes: 600, commuteOneWayMinutes: 30, lunchMinutes: 60 }),
  ];
  for (const result of results) {
    assert.equal(result.nominalHourly, 0);
    assert.equal(result.actualHourly, 0);
    assert.ok(Object.values(result).every((value) => Number.isFinite(value)));
  }
});

test("默认值按双休 22 天、09:00–18:00、单程通勤 30 分钟、午休 60 分钟", () => {
  assert.deepEqual({ ...HOURLY_WAGE_DEFAULTS }, {
    workDays: 22, workStartMinutes: 540, workEndMinutes: 1080, commuteOneWayMinutes: 30, lunchMinutes: 60,
  });
});

test("时间范围：下班早于上班按跨天处理，时间点按 30 分钟一档", () => {
  assert.equal(workSpanMinutes(540, 1080), 540);
  assert.equal(workSpanMinutes(1080, 540), 900);
  assert.equal(workSpanMinutes(540, 540), 0);
  assert.equal(calculateNetWorkHours(540, 1080, 60), 8);
  assert.equal(calculateNetWorkHours(1080, 540, 60), 14);
  assert.equal(calculateNetWorkHours(540, 600, 60), null);
  assert.equal(calculateNetWorkHours(Number.NaN, 1080, 60), null);
  assert.deepEqual(TIME_OPTIONS.slice(0, 4), [0, 30, 60, 90]);
  assert.equal(TIME_OPTIONS.length, 48);
  assert.equal(formatClock(540), "09:00");
  assert.equal(formatClock(1080), "18:00");
  assert.equal(formatClock(1410), "23:30");
  // 展示时长：不满 60 分钟按分钟，满 60 分钟换算成小时
  assert.equal(formatDurationLabel(0), "0 分钟");
  assert.equal(formatDurationLabel(45), "45 分钟");
  assert.equal(formatDurationLabel(60), "1 小时");
  assert.equal(formatDurationLabel(75), "1.25 小时");
  assert.equal(formatDurationLabel(90), "1.5 小时");
  assert.equal(formatDurationLabel(120), "2 小时");
});

test("薪资周期提供月薪与日薪两种口径", () => {
  assert.deepEqual(SALARY_PERIOD_OPTIONS.map((item) => item.key), ["month", "day"]);
  assert.deepEqual(SALARY_PERIOD_OPTIONS.map((item) => item.label), ["月薪", "日薪"]);
});

test("休息制度自动带出折合月均工作天数：双休 22、大小周 24、单休 26，手动不代填", () => {
  assert.deepEqual(WORK_SCHEDULES.map((item) => item.label), ["双休", "大小周", "单休", "手动"]);
  assert.equal(workDaysForSchedule("double"), 22);
  assert.equal(workDaysForSchedule("alternate"), 24);
  assert.equal(workDaysForSchedule("single"), 26);
  assert.equal(workDaysForSchedule("custom"), null);
});

test("由工作天数反推休息制度，对不上 22 / 24 / 26 就算手动", () => {
  assert.equal(scheduleForWorkDays(22), "double");
  assert.equal(scheduleForWorkDays(24), "alternate");
  assert.equal(scheduleForWorkDays(26), "single");
  assert.equal(scheduleForWorkDays(21), "custom");
  assert.equal(scheduleLabelForWorkDays(22), "双休");
  assert.equal(scheduleLabelForWorkDays(24), "大小周");
  assert.equal(scheduleLabelForWorkDays(26), "单休");
  assert.equal(scheduleLabelForWorkDays(23), "手动");
});