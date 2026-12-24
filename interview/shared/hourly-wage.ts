/**
 * 时薪计算的唯一口径（前后端共用）。
 *
 * - 每日工时按上下班时间范围来定：在岗时长 = 下班 − 上班（下班早于上班按跨天算）
 * - 每日工时不含午休：净工时 = 在岗时长 − 午休
 * - 表面时薪：日薪 ÷ 净工时（等价于 月薪 ÷（每月工作天数 × 每日净工时）），只看真正上班的时间
 * - 实际时薪：日薪 ÷（净工时 + 单程通勤 × 2 + 午休）
 *   通勤和午休都是为了这份工作付出的时间，加进分母后时薪会被拉低。
 *   通勤按单程输入，计算时乘以 2 得到每天往返时长。
 *   这里只算时间，不扣通勤费、餐费等其他现金支出。
 */

export type SalaryPeriod = "month" | "day";

export interface HourlyWageInput {
  /** 岗位 / 公司名称 */
  name: string;
  /** 薪资按什么周期输入：month = 月薪，day = 日薪 */
  salaryPeriod: SalaryPeriod;
  /** 输入的薪资数额（元），口径由 salaryPeriod 决定 */
  salaryAmount: number;
  /** 每月工作天数 */
  workDays: number;
  /** 上班时间（自 00:00 起的分钟数，如 09:00 = 540） */
  workStartMinutes: number;
  /** 下班时间（自 00:00 起的分钟数，如 18:00 = 1080）；小于上班时间视为跨天 */
  workEndMinutes: number;
  /** 单程通勤（分钟），计算时乘以 2 当往返 */
  commuteOneWayMinutes: number;
  /** 每天午休（分钟），从在岗时间里扣掉，不算工作时长 */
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
  /** 折算月薪（元 / 月） = 日薪 × 每月工作天数 */
  monthlySalary: number;
  /** 每日净工时（小时） = 在岗时长 − 午休，不含午休 */
  dailyWorkHours: number;
  /** 每天在岗时长（小时，含午休） */
  workSpanHours: number;
  /** 表面时薪（元 / 小时） */
  nominalHourly: number;
  /** 实际时薪（元 / 小时） */
  actualHourly: number;
  /** 表面时薪 - 实际时薪 */
  hourlyGap: number;
  /** 实际时薪比表面时薪低的百分比（0~100） */
  shrinkPercent: number;
  /** 每天往返通勤小时数（单程 × 2） */
  dailyCommuteHours: number;
  /** 每天午休小时数 */
  dailyLunchHours: number;
  /** 每天为工作投入的总小时数（净工时 + 往返通勤 + 午休） */
  dailyTotalHours: number;
  /** 每天被通勤和午休占掉的额外小时数 */
  dailyExtraHours: number;
  /** 每月工作时长（小时，净工时） */
  monthlyWorkHours: number;
  /** 每月被通勤和午休占掉的额外时长（小时） */
  monthlyExtraHours: number;
  /** 每月为工作投入的总时长（小时） */
  monthlyTotalHours: number;
}

export const DAY_MINUTES = 24 * 60;
export const CLOCK_STEP_MINUTES = 30;

/** 时间下拉的候选项：00:00、00:30 … 23:30 */
export const TIME_OPTIONS: ReadonlyArray<number> = Array.from(
  { length: DAY_MINUTES / CLOCK_STEP_MINUTES },
  (_, index) => index * CLOCK_STEP_MINUTES,
);

export const HOURLY_WAGE_DEFAULTS = {
  workDays: 22,
  workStartMinutes: 9 * 60,
  workEndMinutes: 18 * 60,
  commuteOneWayMinutes: 30,
  lunchMinutes: 90,
} as const;

export const SALARY_PERIOD_OPTIONS: ReadonlyArray<{ key: SalaryPeriod; label: string; unit: string }> = [
  { key: "month", label: "月薪", unit: "元 / 月" },
  { key: "day", label: "日薪", unit: "元 / 天" },
];

export type WorkScheduleKey = "double" | "alternate" | "single" | "custom";

/** 休息制度对应的折合月均工作天数：双休 22 天、大小周 24 天、单休 26 天；手动输入为 null */
export const WORK_SCHEDULES: ReadonlyArray<{ key: WorkScheduleKey; label: string; workDays: number | null }> = [
  { key: "double", label: "双休", workDays: 22 },
  { key: "alternate", label: "大小周", workDays: 24 },
  { key: "single", label: "单休", workDays: 26 },
  { key: "custom", label: "手动", workDays: null },
];

export function workDaysForSchedule(key: WorkScheduleKey): number | null {
  return WORK_SCHEDULES.find((item) => item.key === key)?.workDays ?? null;
}

/** 反过来由每月工作天数推休息制度；对不上 22 / 24 / 26 就算手动 */
export function scheduleForWorkDays(workDays: number): WorkScheduleKey {
  return WORK_SCHEDULES.find((item) => item.workDays === workDays)?.key ?? "custom";
}

export function scheduleLabelForWorkDays(workDays: number): string {
  const key = scheduleForWorkDays(workDays);
  return WORK_SCHEDULES.find((item) => item.key === key)?.label ?? "手动";
}

function finiteOrZero(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

/** 把分钟数格式化成 HH:MM（自动按 24 小时取模） */
export function formatClock(minutes: number): string {
  const total = ((Math.round(finiteOrZero(minutes)) % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
  const hh = String(Math.floor(total / 60)).padStart(2, "0");
  const mm = String(total % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

/** 展示时长：不满 60 分钟按分钟显示，满 60 分钟换算成小时（60 → 1 小时、90 → 1.5 小时） */
export function formatDurationLabel(minutes: number): string {
  const rounded = Math.round(finiteOrZero(minutes) * 10) / 10;
  if (Math.abs(rounded) < 60) return `${rounded.toLocaleString("zh-CN", { maximumFractionDigits: 1 })} 分钟`;
  const inHours = Math.round((rounded / 60) * 100) / 100;
  return `${inHours.toLocaleString("zh-CN", { maximumFractionDigits: 2 })} 小时`;
}

/** 在岗分钟数：下班早于上班按跨天算；上下班相同视为 0 */
export function workSpanMinutes(workStartMinutes: number, workEndMinutes: number): number {
  if (!Number.isFinite(workStartMinutes) || !Number.isFinite(workEndMinutes)) return 0;
  const start = workStartMinutes;
  const end = workEndMinutes;
  if (end > start) return end - start;
  if (end < start) return end + DAY_MINUTES - start;
  return 0;
}

/** 每日净工时（小时，不含午休）；扣完午休不足 1 分钟时返回 null */
export function calculateNetWorkHours(
  workStartMinutes: number,
  workEndMinutes: number,
  lunchMinutes: number,
): number | null {
  const span = workSpanMinutes(workStartMinutes, workEndMinutes);
  const netMinutes = span - Math.max(0, finiteOrZero(lunchMinutes));
  return netMinutes > 0 ? netMinutes / 60 : null;
}

export function calculateHourlyWage(
  input: Pick<
    HourlyWageInput,
    | "salaryPeriod"
    | "salaryAmount"
    | "workDays"
    | "workStartMinutes"
    | "workEndMinutes"
    | "commuteOneWayMinutes"
    | "lunchMinutes"
  >,
): HourlyWageBreakdown {
  const salaryAmount = finiteOrZero(input.salaryAmount);
  const workDays = finiteOrZero(input.workDays);
  const commuteOneWayMinutes = Math.max(0, finiteOrZero(input.commuteOneWayMinutes));
  const lunchMinutes = Math.max(0, finiteOrZero(input.lunchMinutes));
  const spanMinutes = workSpanMinutes(input.workStartMinutes, input.workEndMinutes);
  const netMinutes = spanMinutes - lunchMinutes;

  if (salaryAmount <= 0 || workDays <= 0 || netMinutes <= 0) {
    return {
      dailySalary: 0, monthlySalary: 0, dailyWorkHours: 0, workSpanHours: 0,
      nominalHourly: 0, actualHourly: 0, hourlyGap: 0, shrinkPercent: 0,
      dailyCommuteHours: 0, dailyLunchHours: 0, dailyTotalHours: 0, dailyExtraHours: 0,
      monthlyWorkHours: 0, monthlyExtraHours: 0, monthlyTotalHours: 0,
    };
  }

  const dailyWorkHours = netMinutes / 60;
  const workSpanHours = spanMinutes / 60;
  const dailySalary = input.salaryPeriod === "day" ? salaryAmount : salaryAmount / workDays;
  const monthlySalary = dailySalary * workDays;
  const dailyCommuteHours = (commuteOneWayMinutes * 2) / 60;
  const dailyLunchHours = lunchMinutes / 60;
  const dailyExtraHours = dailyCommuteHours + dailyLunchHours;
  const dailyTotalHours = dailyWorkHours + dailyExtraHours;
  const nominalHourly = dailySalary / dailyWorkHours;
  const actualHourly = dailySalary / dailyTotalHours;
  const hourlyGap = nominalHourly - actualHourly;

  return {
    dailySalary,
    monthlySalary,
    dailyWorkHours,
    workSpanHours,
    nominalHourly,
    actualHourly,
    hourlyGap,
    shrinkPercent: nominalHourly > 0 ? (hourlyGap / nominalHourly) * 100 : 0,
    dailyCommuteHours,
    dailyLunchHours,
    dailyTotalHours,
    dailyExtraHours,
    monthlyWorkHours: workDays * dailyWorkHours,
    monthlyExtraHours: workDays * dailyExtraHours,
    monthlyTotalHours: workDays * dailyTotalHours,
  };
}