import assert from "node:assert/strict";
import test from "node:test";

import { calculateHourlyWage, HOURLY_WAGE_DEFAULTS } from "../../shared/hourly-wage.ts";

test("表面时薪只除工作时长，实际时薪把通勤和午休也算进分母", () => {
  const result = calculateHourlyWage({ monthlySalary: 8800, workDays: 22, dailyWorkHours: 8, commuteMinutes: 60, lunchMinutes: 60 });
  assert.equal(result.dailySalary, 400);
  assert.equal(result.nominalHourly, 50);
  assert.equal(result.dailyExtraHours, 2);
  assert.equal(result.dailyTotalHours, 10);
  assert.equal(result.actualHourly, 40);
  assert.equal(result.hourlyGap, 10);
  assert.equal(result.shrinkPercent, 20);
  assert.equal(result.monthlyWorkHours, 176);
  assert.equal(result.monthlyExtraHours, 44);
  assert.equal(result.monthlyTotalHours, 220);
});

test("没有通勤和午休时，实际时薪等于表面时薪", () => {
  const result = calculateHourlyWage({ monthlySalary: 8000, workDays: 20, dailyWorkHours: 8, commuteMinutes: 0, lunchMinutes: 0 });
  assert.equal(result.nominalHourly, 50);
  assert.equal(result.actualHourly, 50);
  assert.equal(result.hourlyGap, 0);
  assert.equal(result.shrinkPercent, 0);
  assert.equal(result.dailyTotalHours, 8);
});

test("通勤只占一部分时，缩水比例跟着通勤与午休之和走", () => {
  // 8000 / 21 天 ≈ 380.95 日薪；每天 8 + 0.5(30 分钟通勤) + 0.5(30 分钟午休) = 9 小时
  const result = calculateHourlyWage({ monthlySalary: 8000, workDays: 21, dailyWorkHours: 8, commuteMinutes: 30, lunchMinutes: 30 });
  assert.ok(Math.abs(result.nominalHourly - 47.619) < 0.001);
  assert.ok(Math.abs(result.actualHourly - 42.328) < 0.001);
  assert.ok(Math.abs(result.shrinkPercent - 11.111) < 0.001);
});

test("输入不完整时返回全 0，不出现 NaN", () => {
  const results = [
    calculateHourlyWage({ monthlySalary: 0, workDays: 22, dailyWorkHours: 8, commuteMinutes: 60, lunchMinutes: 60 }),
    calculateHourlyWage({ monthlySalary: 8000, workDays: 0, dailyWorkHours: 8, commuteMinutes: 60, lunchMinutes: 60 }),
    calculateHourlyWage({ monthlySalary: 8000, workDays: 22, dailyWorkHours: Number.NaN, commuteMinutes: 60, lunchMinutes: 60 }),
  ];
  for (const result of results) {
    assert.equal(result.nominalHourly, 0);
    assert.equal(result.actualHourly, 0);
    assert.ok(Object.values(result).every((value) => Number.isFinite(value)));
  }
});

test("默认值按双休 22 天、8 小时工时、通勤和午休各 1 小时", () => {
  assert.deepEqual({ ...HOURLY_WAGE_DEFAULTS }, { workDays: 22, dailyWorkHours: 8, commuteMinutes: 60, lunchMinutes: 60 });
});