/**
 * 时薪计算的唯一口径（前后端共用）。
 *
 * - 表面时薪：月薪 ÷（每月工作天数 × 每日工作时长），只看真正上班的时间
 * - 实际时薪：月薪 ÷（每月工作天数 ×（每日工作时长 + 每日往返通勤 + 每日午休））
 *   通勤和午休都是为了这份工作付出的时间，加进分母后时薪会被拉低。
 *   这里只算时间，不扣通勤费、餐费等其他现金支出。
 */

export interface HourlyWageInput {
  /** 岗位 / 公司名称 */
  name: string;
  /** 月薪（元） */
  monthlySalary: number;
  /** 每月工作天数 */
  workDays: number;
  /** 每天工作时长（小时，不含午休） */
  dailyWorkHours: number;
  /** 每天往返通勤（分钟） */
  commuteMinutes: number;
  /** 每天午休（分钟） */
  lunchMinutes: number;
  /** 备注（可选） */
  note: string;
}

export interface HourlyWageJob extends HourlyWageInput {
  id: number;
  createdAt: string;
  updatedAt: string;
}

export interface HourlyWageBreakdown {
  /** 日薪（元 / 天） */
  dailySalary: number;
  /** 表面时薪（元 / 小时） */
  nominalHourly: number;
  /** 实际时薪（元 / 小时） */
  actualHourly: number;
  /** 表面时薪 - 实际时薪 */
  hourlyGap: number;
  /** 实际时薪比表面时薪低的百分比（0~100） */
  shrinkPercent: number;
  /** 每天为工作投入的总小时数（工时 + 通勤 + 午休） */
  dailyTotalHours: number;
  /** 每天被通勤和午休占掉的额外小时数 */
  dailyExtraHours: number;
  /** 每月工作时长（小时） */
  monthlyWorkHours: number;
  /** 每月被通勤和午休占掉的额外时长（小时） */
  monthlyExtraHours: number;
  /** 每月为工作投入的总时长（小时） */
  monthlyTotalHours: number;
}

export const HOURLY_WAGE_DEFAULTS = {
  workDays: 22,
  dailyWorkHours: 8,
  commuteMinutes: 60,
  lunchMinutes: 60,
} as const;

function finiteOrZero(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

export function calculateHourlyWage(
  input: Pick<HourlyWageInput, "monthlySalary" | "workDays" | "dailyWorkHours" | "commuteMinutes" | "lunchMinutes">,
): HourlyWageBreakdown {
  const monthlySalary = finiteOrZero(input.monthlySalary);
  const workDays = finiteOrZero(input.workDays);
  const dailyWorkHours = finiteOrZero(input.dailyWorkHours);
  const commuteMinutes = Math.max(0, finiteOrZero(input.commuteMinutes));
  const lunchMinutes = Math.max(0, finiteOrZero(input.lunchMinutes));

  if (monthlySalary <= 0 || workDays <= 0 || dailyWorkHours <= 0) {
    return {
      dailySalary: 0, nominalHourly: 0, actualHourly: 0, hourlyGap: 0, shrinkPercent: 0,
      dailyTotalHours: 0, dailyExtraHours: 0, monthlyWorkHours: 0, monthlyExtraHours: 0, monthlyTotalHours: 0,
    };
  }

  const dailySalary = monthlySalary / workDays;
  const dailyExtraHours = (commuteMinutes + lunchMinutes) / 60;
  const dailyTotalHours = dailyWorkHours + dailyExtraHours;
  const nominalHourly = dailySalary / dailyWorkHours;
  const actualHourly = dailySalary / dailyTotalHours;
  const hourlyGap = nominalHourly - actualHourly;

  return {
    dailySalary,
    nominalHourly,
    actualHourly,
    hourlyGap,
    shrinkPercent: nominalHourly > 0 ? (hourlyGap / nominalHourly) * 100 : 0,
    dailyTotalHours,
    dailyExtraHours,
    monthlyWorkHours: workDays * dailyWorkHours,
    monthlyExtraHours: workDays * dailyExtraHours,
    monthlyTotalHours: workDays * dailyTotalHours,
  };
}