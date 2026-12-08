<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { NButton, NDatePicker, NEmpty, NPopconfirm, NSelect, NSpin, NTag, useMessage } from "naive-ui";
import { api } from "../api";
import { SCORE_BANDS, durationLabel, personLabel, resumeLabel, sessionLabel, statLabel, timeLabel } from "../lib/format";
import { API } from "../../shared/routes.ts";

interface Row {
  id: string; series: string; chapterPath: string; resumePath: string; mode: string; status: string;
  jdPath?: string; resumeFocus?: string;
  startedAt: string; durationMinutes: number; completedCount: number;
  questionCount: number; archivedCount: number; averageScore: number | null;
  /** session = 演练台生成的模拟面试；real = src/private 下本人记录的真实面试 */
  kind?: "session" | "real";
  company?: string; role?: string; fileCount?: number;
}
const isReal = (row: Row) => row.kind === "real";

/** 筛选条件持久化，下次打开还是上次筛的那一档 */
interface Filters { series: string; person: string; status: string; range: [number, number] | null }
const FILTERS_KEY = "history-filters";
function loadFilters(): Partial<Filters> {
  try { return JSON.parse(localStorage.getItem(FILTERS_KEY) ?? "{}") as Partial<Filters>; }
  catch { return {}; }
}

const saved = loadFilters();
const rows = ref<Row[]>([]); const loading = ref(true);
const seriesFilter = ref(saved.series ?? "");
const personFilter = ref(saved.person ?? "");
const statusFilter = ref(saved.status ?? "");
const rangeFilter = ref<[number, number] | null>(saved.range ?? null);

watch([seriesFilter, personFilter, statusFilter, rangeFilter], () => {
  const filters: Filters = {
    series: seriesFilter.value, person: personFilter.value,
    status: statusFilter.value, range: rangeFilter.value,
  };
  localStorage.setItem(FILTERS_KEY, JSON.stringify(filters));
}, { deep: true });

onMounted(async () => {
  try { rows.value = await api<Row[]>(API.interviews); } finally { loading.value = false; }
  // 上次筛的分类/人员可能已经没有对应记录了，落回「全部」免得出现空列表
  if (seriesFilter.value && !rows.value.some((row) => row.series === seriesFilter.value)) seriesFilter.value = "";
  if (personFilter.value && !rows.value.some((row) => personLabel(row.resumePath) === personFilter.value)) personFilter.value = "";
});

const seriesOptions = computed(() => [
  { label: "全部分类", value: "" },
  ...[...new Set(rows.value.map((row) => row.series))].map((name) => ({ label: name, value: name })),
]);
const personOptions = computed(() => [
  { label: "全部人员", value: "" },
  ...[...new Set(rows.value.map((row) => personLabel(row.resumePath)).filter(Boolean))].map((name) => ({ label: name, value: name })),
]);
const STATUS_OPTIONS = [
  { label: "全部状态", value: "" },
  { label: "已结束", value: "completed" },
  { label: "进行中", value: "active" },
  { label: "已暂停", value: "paused" },
];
// 状态标签的三态文案与配色；未知状态按已结束兜底
const STATUS_META = {
  active: { text: "进行中", type: "success" },
  paused: { text: "已暂停", type: "warning" },
  completed: { text: "已结束", type: "default" },
} as const;
const statusMeta = (status: string) => STATUS_META[status as keyof typeof STATUS_META] ?? STATUS_META.completed;

const visible = computed(() => rows.value.filter((row) => {
  if (seriesFilter.value && row.series !== seriesFilter.value) return false;
  if (personFilter.value && (isReal(row) || personLabel(row.resumePath) !== personFilter.value)) return false;
  // 状态与简历是模拟场次才有的字段：筛它们时真实面试自然被排除，别混进来看不懂的结果
  if (statusFilter.value && (isReal(row) || row.status !== statusFilter.value)) return false;
  if (rangeFilter.value) {
    const at = new Date(row.startedAt).getTime();
    const [from, to] = rangeFilter.value;
    // 区间选到某天时，那天 23:59 之前的记录都算在范围内
    if (at < from || at > to + 86_400_000 - 1) return false;
  }
  return true;
}));

const filtering = computed(() => Boolean(
  seriesFilter.value || personFilter.value || statusFilter.value || rangeFilter.value));

const showGuide = ref(false);

const message = useMessage();
const router = useRouter();
/** 正在删的那条 id，用来禁用按钮防重复点击 */
const deletingId = ref("");

/**
 * 整张卡片可点进详情。
 * 用 div + 手动跳转而不是 <router-link>，并且不靠 @click.stop 拦删除按钮：
 * naive-ui 的 NPopconfirm 依赖事件继续冒泡才能展开弹层（在 trigger 或外层 stop 掉就点不开），
 * 所以改成在这里按事件来源判断——点在删除那一块就只当删除，不跳详情。
 */
function targetOf(row: Row) {
  return isReal(row) ? `/real-interview/${encodeURIComponent(row.id)}` : `/history/${row.id}`;
}

function openRow(event: MouseEvent, row: Row) {
  if ((event.target as HTMLElement).closest(".card-delete-wrap")) return;
  void router.push(targetOf(row));
}

/** 未结束的场次可以回到演练台接着面；工作台挂载时会读这个 key 恢复会话 */
function continueInterview(row: Row) {
  localStorage.setItem("interview-session", row.id);
  void router.push("/");
}

/** 进行中或已暂停的模拟面试才能继续 */
const canContinue = (row: Row) => !isReal(row) && (row.status === "active" || row.status === "paused");

/** 删除一条历史记录：服务端只删这一场的 session/messages/attempts，已归档进知识库的题目不动 */
async function removeRow(row: Row) {
  if (deletingId.value) return;
  deletingId.value = row.id;
  try {
    await api(API.interviewDiscard(row.id), { method: "POST" });
    rows.value = rows.value.filter((item) => item.id !== row.id);
    message.success("已删除这条历史记录");
  } catch (error) {
    message.error(error instanceof Error ? error.message : "删除失败");
  } finally { deletingId.value = ""; }
}

function resetFilters() {
  seriesFilter.value = ""; personFilter.value = ""; statusFilter.value = ""; rangeFilter.value = null;
}
</script>

<template>
  <section class="page history-page">
    <div class="history-head">
      <div class="history-title"><div class="eyebrow">SESSION ARCHIVE</div><h1>面试历史</h1></div>
      <p class="muted history-note">回看问题、原始回答和逐题点评。</p>
      <span class="history-count">{{ visible.length }} / {{ rows.length }} 场</span>
      <button class="score-guide-toggle" @click="showGuide = !showGuide">
        <span class="eyebrow">评分标准</span>
        <span>每题 0–100 分{{ showGuide ? "，收起" : "，展开" }}</span>
      </button>
      <router-link class="history-cta" to="/"><n-button type="primary">开始新面试</n-button></router-link>
    </div>

    <div v-if="showGuide" class="score-guide-card">
      <table class="score-guide-table">
        <tbody>
          <tr v-for="band in SCORE_BANDS" :key="band.range">
            <td class="score-range">{{ band.range }}</td>
            <td><strong>{{ band.label }}</strong>：{{ band.hint }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-if="rows.length" class="history-filters">
      <n-select v-model:value="seriesFilter" class="filter-series" :options="seriesOptions" />
      <n-select v-model:value="personFilter" class="filter-person" :options="personOptions" />
      <n-select v-model:value="statusFilter" class="filter-status" :options="STATUS_OPTIONS" />
      <n-date-picker v-model:value="rangeFilter" class="filter-range" type="daterange" clearable
        start-placeholder="起始日期" end-placeholder="结束日期" />
      <n-button :disabled="!filtering" @click="resetFilters">重置</n-button>
    </div>

    <n-spin :show="loading">
      <div v-if="visible.length" class="history-grid">
        <div v-for="row in visible" :key="row.id" class="history-card" role="link" tabindex="0"
          @click="openRow($event, row)" @keydown.enter="router.push(targetOf(row))">
          <div class="history-top">
            <n-tag size="small" :type="isReal(row) ? 'warning' : statusMeta(row.status).type">
              {{ isReal(row) ? "真实面试" : statusMeta(row.status).text }}
            </n-tag>
            <div class="history-top-right">
              <span>{{ timeLabel(row.startedAt) }}</span>
              <!-- 真实面试是仓库里的文件，入口这边不提供删除 -->
              <!-- 这一块不拦冒泡：拦了 naive-ui 的弹层就展不开，改由 openRow 按事件来源忽略 -->
              <span v-if="!isReal(row)" class="card-delete-wrap">
                <n-popconfirm @positive-click="removeRow(row)">
                  <template #trigger>
                    <n-button size="tiny" quaternary :disabled="deletingId === row.id" title="删除这条历史记录">删除</n-button>
                  </template>
                  <div class="confirm-body">
                    <p>本场记录将删除，无法恢复。</p>
                    <p>已归档的题目不受影响。</p>
                  </div>
                </n-popconfirm>
              </span>
            </div>
          </div>
          <h3 v-if="isReal(row)">{{ row.company }}<span v-if="row.role"> · {{ row.role }}</span></h3>
          <h3 v-else>{{ sessionLabel(row) }}</h3>
          <p v-if="isReal(row)">本人记录</p>
          <p v-else>{{ resumeLabel(row.resumePath) }}<span v-if="row.durationMinutes"> · {{ durationLabel(row.durationMinutes) }}</span></p>
          <strong v-if="isReal(row)">共 {{ row.fileCount }} 份材料</strong>
          <strong v-else>{{ statLabel(row.averageScore, row.questionCount, row.archivedCount) }}</strong>
          <div v-if="canContinue(row)" class="history-continue">
            <n-button size="small" type="primary" @click.stop="continueInterview(row)">继续面试</n-button>
          </div>
        </div>
      </div>
      <n-empty v-else-if="!loading" :description="filtering ? '没有符合筛选条件的面试' : '还没有面试记录'" />
    </n-spin>
  </section>
</template>
