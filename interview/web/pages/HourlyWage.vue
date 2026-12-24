<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useMessage } from "naive-ui";
import { api } from "../api";
import { API } from "../../shared/routes.ts";
import {
  HOURLY_WAGE_DEFAULTS,
  calculateHourlyWage,
  type HourlyWageBreakdown,
  type HourlyWageInput,
  type HourlyWageJob,
} from "../../shared/hourly-wage.ts";

/**
 * 时薪计算器：左边填岗位信息，右边实时看表面时薪 / 实际时薪；
 * 下方是保存过的历史岗位，可继续编辑、删除、横向对比。
 * 口径见 shared/hourly-wage.ts：
 *   表面时薪 = 月薪 ÷（月工作天数 × 每日工时）
 *   实际时薪 = 月薪 ÷（月工作天数 ×（每日工时 + 往返通勤 + 午休））
 */

interface FormState {
  name: string;
  // type="number" 的输入框经过 v-model 会自动转成数字，清空时又是空字符串，所以两种都要接住
  monthlySalary: string | number;
  workDays: string | number;
  dailyWorkHours: string | number;
  commuteMinutes: string | number;
  lunchMinutes: string | number;
  note: string;
}

function emptyForm(): FormState {
  return {
    name: "",
    monthlySalary: "",
    workDays: String(HOURLY_WAGE_DEFAULTS.workDays),
    dailyWorkHours: String(HOURLY_WAGE_DEFAULTS.dailyWorkHours),
    commuteMinutes: String(HOURLY_WAGE_DEFAULTS.commuteMinutes),
    lunchMinutes: String(HOURLY_WAGE_DEFAULTS.lunchMinutes),
    note: "",
  };
}

const message = useMessage();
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
  monthlySalary: toNumber(form.value.monthlySalary),
  workDays: toNumber(form.value.workDays),
  dailyWorkHours: toNumber(form.value.dailyWorkHours),
  commuteMinutes: toNumber(form.value.commuteMinutes),
  lunchMinutes: toNumber(form.value.lunchMinutes),
  note: form.value.note.trim(),
}));

const numbersValid = computed(() => {
  const value = draft.value;
  return Number.isFinite(value.monthlySalary) && value.monthlySalary > 0
    && Number.isFinite(value.workDays) && value.workDays > 0
    && Number.isFinite(value.dailyWorkHours) && value.dailyWorkHours > 0
    && Number.isFinite(value.commuteMinutes) && value.commuteMinutes >= 0
    && Number.isFinite(value.lunchMinutes) && value.lunchMinutes >= 0;
});

const preview = computed<HourlyWageBreakdown | null>(() => numbersValid.value ? calculateHourlyWage(draft.value) : null);

/** 结果卡里那条时间占比条：工作 / 通勤 / 午休各占每天投入的多少 */
const segments = computed(() => {
  if (!preview.value) return null;
  const total = preview.value.dailyTotalHours;
  if (total <= 0) return null;
  const commuteHours = Math.max(0, draft.value.commuteMinutes) / 60;
  const lunchHours = Math.max(0, draft.value.lunchMinutes) / 60;
  return {
    work: (draft.value.dailyWorkHours / total) * 100,
    commute: (commuteHours / total) * 100,
    lunch: (lunchHours / total) * 100,
  };
});

const jobCards = computed(() =>
  jobs.value.map((job) => ({ job, breakdown: calculateHourlyWage(job) })),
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
  const rounded = Math.round(value * 10) / 10;
  return `${rounded.toLocaleString("zh-CN", { maximumFractionDigits: 1 })} 分钟`;
}

function percent(value: number): string {
  return `${value.toFixed(1)}%`;
}

function resetForm(): void {
  form.value = emptyForm();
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
    formError.value = "月薪要大于 0，工作天数、工时、通勤和午休都要填有效数字";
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
  form.value = {
    name: job.name,
    monthlySalary: String(job.monthlySalary),
    workDays: String(job.workDays),
    dailyWorkHours: String(job.dailyWorkHours),
    commuteMinutes: String(job.commuteMinutes),
    lunchMinutes: String(job.lunchMinutes),
    note: job.note,
  };
  formError.value = "";
  document.querySelector(".wage-calc")?.scrollIntoView({ behavior: "smooth", block: "start" });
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
        <p class="muted">同样一份月薪，把每天的通勤和午休也算进去，时薪会是多少？</p>
      </div>
    </div>

    <div class="wage-concepts">
      <article class="wage-concept">
        <p class="wage-concept-label">表面时薪 <small>NOMINAL</small></p>
        <p class="wage-formula">月薪 ÷（每月工作天数 × 每日工作时长）</p>
        <p class="wage-concept-text">只看真正上班的时间，也就是招聘时用来对比 offer 的「纸面时薪」。</p>
      </article>
      <article class="wage-concept">
        <p class="wage-concept-label">实际时薪 <small>REAL</small></p>
        <p class="wage-formula">月薪 ÷（每月工作天数 ×（每日工时 + 往返通勤 + 午休））</p>
        <p class="wage-concept-text">通勤和午休也是为了这份工作付掉的时间。加进分母，才是你每小时真正换回的钱。</p>
      </article>
    </div>
    <p class="wage-note">口径只算时间成本，不扣通勤费、餐费等其他现金支出；月薪按同一口径填税前或到手即可。</p>

    <div class="wage-calc">
      <form class="wage-form" @submit.prevent="saveJob">
        <div class="wage-form-head">
          <h2>{{ editingId === null ? "算一份岗位" : "编辑岗位" }}</h2>
          <span v-if="editingId !== null">正在修改已保存的岗位</span>
        </div>

        <div class="wage-fields">
          <div class="wage-field wide">
            <label for="wage-name">岗位名称</label>
            <input
              id="wage-name"
              v-model="form.name"
              type="text"
              maxlength="60"
              placeholder="如：星辰科技 · Java 实习生"
              autocomplete="off"
            />
          </div>
          <div class="wage-field wide">
            <label for="wage-salary">月薪（元）</label>
            <input
              id="wage-salary"
              v-model="form.monthlySalary"
              type="number"
              min="0"
              step="100"
              inputmode="decimal"
              placeholder="如：8800"
            />
          </div>
          <div class="wage-field">
            <label for="wage-days">每月工作天数</label>
            <input id="wage-days" v-model="form.workDays" type="number" min="1" max="31" step="0.5" inputmode="decimal" />
            <span class="wage-field-hint">双休按 22 天左右，按实际出勤填</span>
          </div>
          <div class="wage-field">
            <label for="wage-hours">每日工作时长（小时）</label>
            <input id="wage-hours" v-model="form.dailyWorkHours" type="number" min="0.5" max="24" step="0.5" inputmode="decimal" />
            <span class="wage-field-hint">不含午休的净工时</span>
          </div>
          <div class="wage-field">
            <label for="wage-commute">每日往返通勤（分钟）</label>
            <input id="wage-commute" v-model="form.commuteMinutes" type="number" min="0" max="720" step="5" inputmode="numeric" />
            <span class="wage-field-hint">来回合计；只算单程就自己乘 2</span>
          </div>
          <div class="wage-field">
            <label for="wage-lunch">每日午休（分钟）</label>
            <input id="wage-lunch" v-model="form.lunchMinutes" type="number" min="0" max="720" step="5" inputmode="numeric" />
            <span class="wage-field-hint">在公司被占掉、但不计薪的午休</span>
          </div>
          <div class="wage-field wide">
            <label for="wage-note">备注（可选）</label>
            <input
              id="wage-note"
              v-model="form.note"
              type="text"
              maxlength="200"
              placeholder="如：2026 暑期实习 / 转正前的待遇"
              autocomplete="off"
            />
          </div>
        </div>

        <p v-if="formError" class="wage-form-error" role="alert">{{ formError }}</p>

        <div class="wage-form-foot">
          <button type="button" class="wage-btn ghost" :disabled="saving" @click="resetForm">重置</button>
          <div class="wage-buttons">
            <button v-if="editingId !== null" type="button" class="wage-btn" :disabled="saving" @click="cancelEdit">取消编辑</button>
            <button type="submit" class="wage-btn primary" :disabled="saving">
              {{ saving ? "保存中…" : editingId === null ? "保存岗位" : "更新岗位" }}
            </button>
          </div>
        </div>
      </form>

      <aside class="wage-result" aria-live="polite">
        <p class="wage-result-eyebrow">实时计算</p>
        <template v-if="preview && segments">
          <p class="wage-result-label">实际时薪</p>
          <p class="wage-result-actual">{{ money(preview.actualHourly) }}<small>/ 小时</small></p>
          <p class="wage-result-cap">表面 {{ money(preview.nominalHourly) }}，实际每小时少赚 {{ money(preview.hourlyGap) }}</p>
          <dl class="wage-result-rows">
            <div>
              <dt>表面时薪</dt>
              <dd>{{ money(preview.nominalHourly) }}</dd>
            </div>
            <div>
              <dt>时薪缩水</dt>
              <dd>-{{ percent(preview.shrinkPercent) }}</dd>
            </div>
            <div>
              <dt>每天投入</dt>
              <dd>{{ hours(preview.dailyTotalHours) }}</dd>
            </div>
            <div>
              <dt>每月投入</dt>
              <dd>{{ hours(preview.monthlyTotalHours) }}</dd>
            </div>
          </dl>
          <div class="wage-bar" aria-hidden="true">
            <span class="wage-bar-work" :style="{ width: segments.work + '%' }"></span>
            <span class="wage-bar-commute" :style="{ width: segments.commute + '%' }"></span>
            <span class="wage-bar-lunch" :style="{ width: segments.lunch + '%' }"></span>
          </div>
          <ul class="wage-legend">
            <li><i class="wage-dot work"></i>工作 {{ hours(draft.dailyWorkHours) }}</li>
            <li><i class="wage-dot commute"></i>通勤 {{ minutesLabel(draft.commuteMinutes) }}</li>
            <li><i class="wage-dot lunch"></i>午休 {{ minutesLabel(draft.lunchMinutes) }}</li>
          </ul>
          <p class="wage-result-meta">
            每月为工作投入 <strong>{{ hours(preview.monthlyTotalHours) }}</strong>，其中通勤和午休占
            <strong>{{ hours(preview.monthlyExtraHours) }}</strong>。
          </p>
        </template>
        <p v-else class="wage-result-empty">填好月薪、每月工作天数和每日工时，这里会实时算出你的表面时薪和实际时薪。</p>
      </aside>
    </div>

    <section class="wage-saved">
      <div class="wage-saved-head">
        <h2>历史岗位</h2>
        <span class="wage-saved-count">{{ jobs.length ? `${jobs.length} 个已保存` : "还没有保存" }}</span>
      </div>

      <div v-if="listError" class="wage-empty">
        <p>{{ listError }}</p>
        <button type="button" class="wage-btn" @click="loadJobs">重新加载</button>
      </div>
      <div v-else-if="loading" class="wage-empty">正在读取历史岗位…</div>
      <div v-else-if="!jobCards.length" class="wage-empty">
        还没有保存的岗位。填好上面的数字，点「保存岗位」把它留在这里，以后可以横向对比。
      </div>
      <div v-else class="wage-grid">
        <article
          v-for="card in jobCards"
          :key="card.job.id"
          class="wage-job"
          :class="{ editing: editingId === card.job.id }"
        >
          <div class="wage-job-head">
            <div>
              <h3 class="wage-job-name">{{ card.job.name }}</h3>
              <p v-if="card.job.note" class="wage-job-note">{{ card.job.note }}</p>
            </div>
            <span v-if="card.job.id === bestJobId" class="wage-job-badge">实际时薪最高</span>
          </div>

          <div class="wage-job-rates">
            <div class="wage-job-rate">
              <span>表面时薪</span>
              <strong>{{ money(card.breakdown.nominalHourly) }}</strong>
            </div>
            <div class="wage-job-rate actual">
              <span>实际时薪</span>
              <strong>{{ money(card.breakdown.actualHourly) }}</strong>
              <small>-{{ percent(card.breakdown.shrinkPercent) }}</small>
            </div>
          </div>

          <p class="wage-job-params">
            <span>月薪 {{ money(card.job.monthlySalary) }}</span>
            <span>每月 {{ card.job.workDays }} 天</span>
            <span>每天 {{ card.job.dailyWorkHours }} 小时</span>
            <span>通勤 {{ minutesLabel(card.job.commuteMinutes) }}</span>
            <span>午休 {{ minutesLabel(card.job.lunchMinutes) }}</span>
          </p>

          <div class="wage-job-actions">
            <button type="button" class="wage-job-act" @click="startEdit(card.job)">编辑</button>
            <button type="button" class="wage-job-act danger" @click="removeJob(card.job)">删除</button>
          </div>
        </article>
      </div>
    </section>
  </section>
</template>