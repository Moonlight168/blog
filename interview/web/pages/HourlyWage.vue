<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useMessage } from "naive-ui";
import { api } from "../api";
import { API } from "../../shared/routes.ts";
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
  type HourlyWageBreakdown,
  type HourlyWageInput,
  type HourlyWageJob,
  type SalaryPeriod,
  type WorkScheduleKey,
} from "../../shared/hourly-wage.ts";

/**
 * 时薪计算器：左边填岗位信息，右边实时看表面时薪 / 实际时薪；
 * 下方是保存过的历史岗位，可继续编辑、删除、横向对比。
 * 口径见 shared/hourly-wage.ts：
 *   每日工时 = 下班 − 上班 − 午休（不含午休）
 *   表面时薪 = 日薪 ÷ 每日工时（月薪按 每月工作天数 折算日薪）
 *   实际时薪 = 日薪 ÷（每日工时 + 单程通勤 × 2 + 午休）
 */

interface FormState {
  name: string;
  salaryPeriod: SalaryPeriod;
  // type="number" 的输入框经过 v-model 会自动转成数字，清空时又是空字符串，所以两种都要接住
  salaryAmount: string | number;
  workDays: string | number;
  workStartMinutes: string | number;
  workEndMinutes: string | number;
  commuteOneWayMinutes: string | number;
  lunchMinutes: string | number;
  note: string;
}

function emptyForm(): FormState {
  return {
    name: "",
    salaryPeriod: "month",
    salaryAmount: "",
    workDays: String(HOURLY_WAGE_DEFAULTS.workDays),
    workStartMinutes: HOURLY_WAGE_DEFAULTS.workStartMinutes,
    workEndMinutes: HOURLY_WAGE_DEFAULTS.workEndMinutes,
    commuteOneWayMinutes: String(HOURLY_WAGE_DEFAULTS.commuteOneWayMinutes),
    lunchMinutes: String(HOURLY_WAGE_DEFAULTS.lunchMinutes),
    note: "",
  };
}

const message = useMessage();
const salaryPeriodOptions = SALARY_PERIOD_OPTIONS;
const scheduleOptions = WORK_SCHEDULES;
const timeOptions = TIME_OPTIONS;
const schedule = ref<WorkScheduleKey>("double");
const form = ref<FormState>(emptyForm());
const jobs = ref<HourlyWageJob[]>([]);
const loading = ref(true);
const listError = ref("");
const saving = ref(false);
const formError = ref("");
const editingId = ref<number | null>(null);

function toNumber(value: string | number): number {
  if (typeof value === "number") return value;
  const trimmed = value.trim();
  return trimmed ? Number(trimmed) : Number.NaN;
}

const draft = computed<HourlyWageInput>(() => ({
  name: form.value.name.trim(),
  salaryPeriod: form.value.salaryPeriod,
  salaryAmount: toNumber(form.value.salaryAmount),
  workDays: toNumber(form.value.workDays),
  workStartMinutes: toNumber(form.value.workStartMinutes),
  workEndMinutes: toNumber(form.value.workEndMinutes),
  commuteOneWayMinutes: toNumber(form.value.commuteOneWayMinutes),
  lunchMinutes: toNumber(form.value.lunchMinutes),
  note: form.value.note.trim(),
}));

/** 每日净工时（不含午休）；扣完午休没有有效工时则为 null */
const netWorkHours = computed(() =>
  calculateNetWorkHours(draft.value.workStartMinutes, draft.value.workEndMinutes, draft.value.lunchMinutes),
);

const netWorkLabel = computed(() =>
  netWorkHours.value === null ? "扣除午休后没有有效工时" : `扣除午休后工作 ${hours(netWorkHours.value)}`,
);

const numbersValid = computed(() => {
  const value = draft.value;
  return Number.isFinite(value.salaryAmount) && value.salaryAmount > 0
    && Number.isFinite(value.workDays) && value.workDays > 0
    && netWorkHours.value !== null
    && Number.isFinite(value.commuteOneWayMinutes) && value.commuteOneWayMinutes >= 0
    && Number.isFinite(value.lunchMinutes) && value.lunchMinutes >= 0;
});

const preview = computed<HourlyWageBreakdown | null>(() => numbersValid.value ? calculateHourlyWage(draft.value) : null);

/** 结果卡里那条时间占比条：工作 / 往返通勤（单程 × 2） / 午休各占每天投入的多少 */
const segments = computed(() => {
  if (!preview.value) return null;
  const total = preview.value.dailyTotalHours;
  if (total <= 0) return null;
  const commuteHours = (Math.max(0, draft.value.commuteOneWayMinutes) * 2) / 60;
  const lunchHours = Math.max(0, draft.value.lunchMinutes) / 60;
  return {
    work: (preview.value.dailyWorkHours / total) * 100,
    commute: (commuteHours / total) * 100,
    lunch: (lunchHours / total) * 100,
  };
});

type WageSortKey = "actual" | "nominal";

const sortOptions: ReadonlyArray<{ key: WageSortKey; label: string }> = [
  { key: "actual", label: "实际时薪" },
  { key: "nominal", label: "表面时薪" },
];
const sortKey = ref<WageSortKey>("actual");

/** 历史岗位按所选时薪从高到低排；并列时看实际时薪，再按新保存的在前 */
const jobCards = computed(() =>
  jobs.value
    .map((job) => ({
      job,
      breakdown: calculateHourlyWage(job),
      schedule: scheduleLabelForWorkDays(job.workDays),
    }))
    .sort((a, b) => {
      const primary = sortKey.value === "actual"
        ? b.breakdown.actualHourly - a.breakdown.actualHourly
        : b.breakdown.nominalHourly - a.breakdown.nominalHourly;
      return primary || (b.breakdown.actualHourly - a.breakdown.actualHourly) || (b.job.id - a.job.id);
    }),
);

/** 保存了多个岗位时，给实际时薪最高的那条挂个标记 */
const bestJobId = computed<number | null>(() => {
  if (jobCards.value.length < 2) return null;
  let best = jobCards.value[0];
  for (const card of jobCards.value) {
    if (card.breakdown.actualHourly > best.breakdown.actualHourly) best = card;
  }
  return best.job.id;
});

function money(value: number): string {
  return `¥${value.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function hours(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return `${rounded.toLocaleString("zh-CN", { maximumFractionDigits: 1 })} 小时`;
}

function minutesLabel(value: number): string {
  return formatDurationLabel(value);
}

function percent(value: number): string {
  return `${value.toFixed(1)}%`;
}

/** 点「双休 / 大小周 / 单休」自动带出月均工作天数；点「手动」后由输入框决定 */
function pickSchedule(key: WorkScheduleKey): void {
  schedule.value = key;
  const days = workDaysForSchedule(key);
  if (days !== null) form.value.workDays = String(days);
}

/** 直接改天数输入框时自动切到「手动」 */
function markCustom(): void {
  if (schedule.value !== "custom") schedule.value = "custom";
}

/** 切换月薪 / 日薪，只改口径，不清空已填的数额 */
function pickSalaryPeriod(period: SalaryPeriod): void {
  form.value.salaryPeriod = period;
}

function resetForm(): void {
  form.value = emptyForm();
  schedule.value = "double";
  editingId.value = null;
  formError.value = "";
}

async function loadJobs(): Promise<void> {
  loading.value = true;
  listError.value = "";
  try {
    jobs.value = await api<HourlyWageJob[]>(API.hourlyWages);
  } catch (error) {
    listError.value = error instanceof Error ? error.message : "读取历史岗位失败";
  } finally {
    loading.value = false;
  }
}

async function saveJob(): Promise<void> {
  if (saving.value) return;
  if (!draft.value.name) {
    formError.value = "请填写岗位名称";
    return;
  }
  if (!numbersValid.value) {
    formError.value = "薪资要大于 0，上下班时间扣除午休后要有工时，天数、通勤和午休都要填有效数字";
    return;
  }

  saving.value = true;
  formError.value = "";
  const payload = draft.value;
  try {
    if (editingId.value === null) {
      const created = await api<HourlyWageJob>(API.hourlyWages, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      jobs.value = [created, ...jobs.value];
      message.success("已保存这个岗位");
    } else {
      const updated = await api<HourlyWageJob>(API.hourlyWage(editingId.value), {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      jobs.value = jobs.value.map((job) => (job.id === updated.id ? updated : job));
      message.success("已更新这个岗位");
    }
    resetForm();
  } catch (error) {
    formError.value = error instanceof Error ? error.message : "保存失败，请重试";
  } finally {
    saving.value = false;
  }
}

function startEdit(job: HourlyWageJob): void {
  editingId.value = job.id;
  schedule.value = scheduleForWorkDays(job.workDays);
  form.value = {
    name: job.name,
    salaryPeriod: job.salaryPeriod,
    salaryAmount: String(job.salaryAmount),
    workDays: String(job.workDays),
    workStartMinutes: job.workStartMinutes,
    workEndMinutes: job.workEndMinutes,
    commuteOneWayMinutes: String(job.commuteOneWayMinutes),
    lunchMinutes: String(job.lunchMinutes),
    note: job.note,
  };
  formError.value = "";
  document.querySelector(".wage-stage")?.scrollIntoView({ behavior: "smooth", block: "start" });
}

function cancelEdit(): void {
  resetForm();
}

async function removeJob(job: HourlyWageJob): Promise<void> {
  if (!window.confirm(`删除「${job.name}」这条岗位记录？`)) return;
  try {
    await api(API.hourlyWage(job.id), { method: "DELETE" });
    jobs.value = jobs.value.filter((item) => item.id !== job.id);
    if (editingId.value === job.id) resetForm();
    message.success("已删除这条岗位记录");
  } catch (error) {
    message.error(error instanceof Error ? error.message : "删除失败，请重试");
  }
}

onMounted(() => {
  void loadJobs();
});
</script>

<template>
  <section class="page wage-page">
    <div class="page-title">
      <div>
        <div class="eyebrow">REAL HOURLY WAGE</div>
        <h1>时薪计算器</h1>
        <p class="muted">把通勤和午休也算进去，看看这份工作真正折合多少时薪。</p>
      </div>
    </div>

    <div class="wage-stage">
      <form class="wage-form" novalidate @submit.prevent="saveJob">
        <div class="wage-form-title">
          <h2>{{ editingId === null ? "岗位信息" : "编辑岗位" }}</h2>
          <button v-if="editingId !== null" type="button" class="wage-link" :disabled="saving" @click="cancelEdit">取消编辑</button>
        </div>

        <div class="wage-fields">
          <label class="wage-field wide">
            <span>岗位名称</span>
            <input
              id="wage-name"
              v-model="form.name"
              type="text"
              maxlength="60"
              placeholder="如：星辰科技 · Java 实习生"
              autocomplete="off"
            />
          </label>

          <div class="wage-field wide">
            <span>薪资</span>
            <div class="wage-salary-row">
              <div class="wage-seg wage-seg-small" role="group" aria-label="薪资周期">
                <button
                  v-for="option in salaryPeriodOptions"
                  :key="option.key"
                  type="button"
                  class="wage-seg-btn"
                  :class="{ active: form.salaryPeriod === option.key }"
                  :aria-pressed="form.salaryPeriod === option.key"
                  @click="pickSalaryPeriod(option.key)"
                >{{ option.label }}</button>
              </div>
              <span class="wage-money-wrap">
                <input
                  id="wage-salary"
                  v-model="form.salaryAmount"
                  type="number"
                  min="0"
                  step="any"
                  inputmode="decimal"
                  :placeholder="form.salaryPeriod === 'month' ? '如：8800' : '如：400'"
                  aria-label="薪资金额"
                />
                <em>{{ form.salaryPeriod === "month" ? "元 / 月" : "元 / 天" }}</em>
              </span>
            </div>
          </div>

          <div class="wage-field wide">
            <span>每月工作天数</span>
            <div class="wage-schedule">
              <div class="wage-seg" role="group" aria-label="休息制度">
                <button
                  v-for="option in scheduleOptions"
                  :key="option.key"
                  type="button"
                  class="wage-seg-btn"
                  :class="{ active: schedule === option.key }"
                  :aria-pressed="schedule === option.key"
                  @click="pickSchedule(option.key)"
                >{{ option.label }}</button>
              </div>
              <span class="wage-days-wrap">
                <input
                  id="wage-days"
                  v-model="form.workDays"
                  type="number"
                  min="1"
                  max="31"
                  step="any"
                  inputmode="decimal"
                  aria-label="每月工作天数"
                  @input="markCustom"
                />
                <em>天</em>
              </span>
            </div>
            <p class="wage-field-hint wage-hint-schedule">双休 22 天 · 大小周 24 天 · 单休 26 天（折合月均），切「手动」可直接改数字</p>
          </div>

          <div class="wage-field wide">
            <span>工作时间</span>
            <div class="wage-time-row">
              <select id="wage-start" v-model.number="form.workStartMinutes" aria-label="上班时间">
                <option v-for="minute in timeOptions" :key="minute" :value="minute">{{ formatClock(minute) }}</option>
              </select>
              <em>至</em>
              <select id="wage-end" v-model.number="form.workEndMinutes" aria-label="下班时间">
                <option v-for="minute in timeOptions" :key="minute" :value="minute">{{ formatClock(minute) }}</option>
              </select>
              <span class="wage-time-note">{{ netWorkLabel }}</span>
            </div>
            <p class="wage-field-hint">
              <span class="wage-hint-full">每日工时不包含午休：下班时间 − 上班时间 − 午休 = 净工时</span>
              <span class="wage-hint-short">不含午休：下班 − 上班 − 午休 = 净工时</span>
            </p>
          </div>
          <label class="wage-field">
            <span>单程通勤（分钟）</span>
            <input id="wage-commute" v-model="form.commuteOneWayMinutes" type="number" min="0" max="360" step="any" inputmode="numeric" />
          </label>
          <label class="wage-field">
            <span>每日午休（分钟）</span>
            <input id="wage-lunch" v-model="form.lunchMinutes" type="number" min="0" max="720" step="any" inputmode="numeric" />
          </label>
          <label class="wage-field wide">
            <span>备注 <em>可选</em></span>
            <input
              id="wage-note"
              v-model="form.note"
              type="text"
              maxlength="200"
              placeholder="如：2026 暑期实习"
              autocomplete="off"
            />
          </label>
        </div>

        <p v-if="formError" class="wage-form-error" role="alert">{{ formError }}</p>

        <div class="wage-actions">
          <button type="submit" class="wage-submit" :disabled="saving">
            {{ saving ? "保存中…" : editingId === null ? "保存岗位" : "更新岗位" }}
          </button>
          <button type="button" class="wage-reset" :disabled="saving" @click="resetForm">清空</button>
        </div>
      </form>

      <aside class="wage-result" aria-live="polite">
        <template v-if="preview && segments">
          <p class="wage-result-label">实际时薪</p>
          <p class="wage-result-actual">{{ money(preview.actualHourly) }}<small>/ 小时</small></p>
          <p class="wage-result-sub">
            表面 {{ money(preview.nominalHourly) }}<span>·</span>每小时少赚 {{ money(preview.hourlyGap) }}<span>·</span>缩水 {{ percent(preview.shrinkPercent) }}
          </p>
          <div class="wage-bar" aria-hidden="true">
            <span class="wage-bar-work" :style="{ width: segments.work + '%' }"></span>
            <span class="wage-bar-commute" :style="{ width: segments.commute + '%' }"></span>
            <span class="wage-bar-lunch" :style="{ width: segments.lunch + '%' }"></span>
          </div>
          <ul class="wage-legend">
            <li><i class="wage-dot work"></i>工作 {{ hours(preview.dailyWorkHours) }}</li>
            <li><i class="wage-dot commute"></i>通勤 {{ minutesLabel(draft.commuteOneWayMinutes * 2) }}</li>
            <li><i class="wage-dot lunch"></i>午休 {{ minutesLabel(draft.lunchMinutes) }}</li>
          </ul>
          <p class="wage-result-foot">
            每天投入 <strong>{{ hours(preview.dailyTotalHours) }}</strong>，每月 <strong>{{ hours(preview.monthlyTotalHours) }}</strong><span class="wage-foot-extra">，其中通勤和午休占 {{ hours(preview.monthlyExtraHours) }}</span>。
          </p>
        </template>
        <template v-else>
          <p class="wage-result-label">实际时薪</p>
          <p class="wage-result-actual placeholder">¥—</p>
          <p class="wage-result-empty">填入薪资后，这里实时算出表面时薪与实际时薪。</p>
        </template>
      </aside>
    </div>

    <details class="wage-explain">
      <summary>表面时薪与实际时薪怎么算？</summary>
      <div class="wage-explain-body">
        <div>
          <h3>表面时薪</h3>
          <p class="wage-formula">日薪 ÷ 每日工作时长（不含午休）</p>
          <p>只看真正上班的时间，也就是招聘时用来对比 offer 的「纸面时薪」。按月薪填写时，先按 日薪 = 月薪 ÷ 每月工作天数 折算。</p>
        </div>
        <div>
          <h3>实际时薪</h3>
          <p class="wage-formula">日薪 ÷（每日工时 + 单程通勤 × 2 + 午休）</p>
          <p>往返通勤和午休也是为了这份工作付出的时间；加进分母，才是你每小时真正换回的钱。</p>
        </div>
        <p class="wage-explain-note">每日工时不含午休：下班时间 − 上班时间 − 午休 = 净工时；通勤按单程填写，计算时自动乘以 2。只算时间成本，不扣通勤费、餐费等现金支出；薪资按同一口径填税前或到手即可。</p>
      </div>
    </details>

    <section class="wage-saved">
      <div class="wage-saved-head">
        <h2>历史岗位</h2>
        <div class="wage-saved-tools">
          <div class="wage-sort" role="group" aria-label="历史岗位排序">
            <button
              v-for="option in sortOptions"
              :key="option.key"
              type="button"
              class="wage-sort-btn"
              :class="{ active: sortKey === option.key }"
              :aria-pressed="sortKey === option.key"
              @click="sortKey = option.key"
            >按{{ option.label }}</button>
          </div>
          <span class="wage-saved-count">{{ jobs.length ? `${jobs.length} 个` : "还没有保存" }}</span>
        </div>
      </div>

      <div v-if="listError" class="wage-empty">
        <p>{{ listError }}</p>
        <button type="button" class="wage-retry" @click="loadJobs">重新加载</button>
      </div>
      <div v-else-if="loading" class="wage-empty">正在读取历史岗位…</div>
      <div v-else-if="!jobCards.length" class="wage-empty">
        还没有保存的岗位，填好数字点「保存岗位」就能留档对比。
      </div>
      <ul v-else class="wage-list">
        <li
          v-for="card in jobCards"
          :key="card.job.id"
          class="wage-row"
          :class="{ editing: editingId === card.job.id }"
        >
          <div class="wage-row-main">
            <div class="wage-row-title">
              <h3>{{ card.job.name }}</h3>
              <span v-if="card.job.id === bestJobId" class="wage-tag">实际最高</span>
            </div>
            <p v-if="card.job.note" class="wage-row-note">{{ card.job.note }}</p>
            <div class="wage-row-params">
              <span class="wage-fact-group">
                <span class="wage-fact">
                  <em>{{ card.job.salaryPeriod === "day" ? "日薪" : "月薪" }}</em>
                  {{ money(card.job.salaryAmount) }}
                  <small v-if="card.job.salaryPeriod === 'day'">≈ 月薪 {{ money(card.breakdown.monthlySalary) }}</small>
                </span>
                <span class="wage-fact"><em>{{ card.schedule }}</em>{{ card.job.workDays }} 天/月</span>
              </span>
              <span class="wage-fact-group">
                <span class="wage-fact">{{ formatClock(card.job.workStartMinutes) }}–{{ formatClock(card.job.workEndMinutes) }}</span>
                <span class="wage-fact"><em>单程通勤</em>{{ minutesLabel(card.job.commuteOneWayMinutes) }}</span>
                <span class="wage-fact"><em>午休</em>{{ minutesLabel(card.job.lunchMinutes) }}</span>
              </span>
            </div>
          </div>

          <div class="wage-row-rates">
            <div>
              <span>表面时薪</span>
              <strong>{{ money(card.breakdown.nominalHourly) }}</strong>
            </div>
            <div class="actual">
              <span>实际时薪</span>
              <strong>{{ money(card.breakdown.actualHourly) }}</strong>
              <small>-{{ percent(card.breakdown.shrinkPercent) }}</small>
            </div>
          </div>

          <div class="wage-row-actions">
            <button type="button" class="wage-row-act" @click="startEdit(card.job)">编辑</button>
            <button type="button" class="wage-row-act danger" @click="removeJob(card.job)">删除</button>
          </div>
        </li>
      </ul>
    </section>
  </section>
</template>