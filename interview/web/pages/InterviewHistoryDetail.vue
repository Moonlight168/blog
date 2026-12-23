<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { NButton, NPopconfirm, NSpin, useMessage } from "naive-ui";
import { api } from "../api";
import { renderMarkdown } from "../lib/markdown";
import OptimizeText from "../components/OptimizeText.vue";
import { elapsedLabel, interviewTimeRange, jobLabel, personLabel, sessionLabel, timeLabel } from "../lib/format";
import type { Message, Session } from "../../shared/types.ts";
import { API } from "../../shared/routes.ts";

const route = useRoute(); const loading = ref(true);
const router = useRouter();
const message = useMessage();
const deleting = ref(false);
/** 正在删的那道题，用来禁用按钮防重复点击 */
const deletingAttemptId = ref<number | null>(null);
/** 优化成功后重新拉一次报告，标准答案与追问都以服务端为准 */
async function reloadReport() {
  detail.value = await api(API.interviewReport(String(route.params.id)));
}

/** 删除单题：只删本场历史，已归档的题库与答题历史不受影响 */
async function removeAttempt(attempt: Attempt) {
  if (deletingAttemptId.value !== null) return;
  const id = String(route.params.id);
  deletingAttemptId.value = attempt.id;
  try {
    await api(API.interviewAttemptDelete(id, attempt.id), { method: "DELETE" });
    // 重新拉一次报告，场均分、题数、已归档数都跟着服务端重算
    detail.value = await api(API.interviewReport(id));
    message.success("已删除这道题");
  } catch (error) {
    message.error(error instanceof Error ? error.message : "删除失败");
  } finally { deletingAttemptId.value = null; }
}

/** 删除本场历史记录：服务端只删这一场的 session/messages/attempts，已归档进知识库的题目不动 */
async function removeSession() {
  if (deleting.value) return;
  deleting.value = true;
  try {
    await api(API.interviewDiscard(String(route.params.id)), { method: "POST" });
    message.success("已删除本场记录");
    await router.push("/history");
  } catch (error) {
    message.error(error instanceof Error ? error.message : "删除失败");
  } finally { deleting.value = false; }
}
/** 追问不计分、不归档，但属于本场记录，挂在发生时的题目下回看 */
interface FollowupExchange { id?: number; question: string; answer: string; createdAt?: string }
/** 总评是三行固定格式，breaks:true 让单换行也生效；html:false 已转义原始 HTML */
interface Attempt {
  id: number; questionTitle: string; rawAnswer: string;
  evaluation: { score: number; comment: string };
  standardAnswer: string;
  /** 直接查看答案：没有作答，不计分、不归档 */
  revealed?: boolean;
  followups?: FollowupExchange[];
}
const detail = ref<{
  session: Session; messages: Message[]; attempts: Attempt[];
  questionCount: number; answeredCount: number; viewedCount: number; unansweredCount: number; averageScore: number | null;
}>();

// 结束时生成的总评存在消息里，之前拿回来了却没渲染
const summary = computed(() => detail.value?.messages.find((message) => message.kind === "summary")?.content ?? "");
const timeRange = computed(() => detail.value
  ? interviewTimeRange(detail.value.session.startedAt, detail.value.session.endedAt)
  : null);

onMounted(async () => { try { detail.value = await api(API.interviewReport(String(route.params.id))); } finally { loading.value = false; } });
</script>

<template>
  <section class="page detail-page"><router-link to="/history"><n-button quaternary>← 返回历史</n-button></router-link>
    <n-spin :show="loading"><template v-if="detail">
      <div class="detail-hero">
        <h1>{{ sessionLabel(detail.session) }}</h1>
        <dl class="hero-metrics" aria-label="面试统计">
          <div v-if="detail.averageScore !== null" class="hero-score"><dt>均分</dt><dd>{{ detail.averageScore }}<small>/100</small></dd></div>
          <div><dt>出题</dt><dd>{{ detail.questionCount }}</dd></div>
          <div><dt>已答</dt><dd>{{ detail.answeredCount }}</dd></div>
          <div><dt>仅看参考答案</dt><dd>{{ detail.viewedCount }}</dd></div>
          <div><dt>未作答</dt><dd>{{ detail.unansweredCount }}</dd></div>
        </dl>
        <dl class="history-meta">
          <div><dt>面试人</dt><dd>{{ personLabel(detail.session.resumePath) || "未记录" }}</dd></div>
          <div><dt>面试简历</dt><dd>{{ detail.session.resumePath?.split(/[\\/]/).pop() || "未记录" }}</dd></div>
          <div><dt>进行方式</dt><dd>{{ detail.session.settings?.full ? "完整模拟" : "专项练习" }}</dd></div>
          <div v-if="detail.session.jdPath && !sessionLabel(detail.session).endsWith(' · ' + jobLabel(detail.session.jdPath))">
            <dt>目标岗位</dt><dd>{{ jobLabel(detail.session.jdPath) }}</dd>
          </div>
          <div class="history-time"><dt>面试时间</dt>
            <dd v-if="timeRange" class="history-time-range">
              <time :datetime="detail.session.startedAt" :title="timeLabel(detail.session.startedAt)">
                <strong>{{ timeRange.start.clock }}</strong>
                <span>{{ timeRange.start.date }}<template v-if="!timeRange.end"> 起</template></span>
              </time>
              <template v-if="timeRange.end">
                <span class="history-time-divider" aria-hidden="true">→</span>
                <time :datetime="detail.session.endedAt ?? undefined" :title="timeLabel(detail.session.endedAt ?? '')">
                  <strong>{{ timeRange.end.clock }}</strong>
                  <span v-if="timeRange.end.date">{{ timeRange.end.date }}</span>
                </time>
              </template>
            </dd>
            <dd v-else>未记录</dd>
          </div>
          <div><dt>用时</dt><dd>{{ elapsedLabel(detail.session) }}</dd></div>
        </dl>
        <div class="hero-actions">
          <n-popconfirm @positive-click="removeSession">
            <template #trigger>
              <button class="hero-delete" :disabled="deleting" title="删除本场历史记录">删除本场记录</button>
            </template>
            <div class="confirm-body">
              <p>本场记录将删除，无法恢复。</p>
            </div>
          </n-popconfirm>
        </div>
      </div>
      <section v-if="summary" class="review-summary">
        <span class="message-label">本场总评</span>
        <!-- eslint-disable-next-line vue/no-v-html -- markdown-it 以 html:false 渲染，已转义原始 HTML -->
        <div class="summary-body" v-html="renderMarkdown(summary)" />
      </section>
      <div class="attempts">
        <article v-for="(attempt, index) in detail.attempts" :key="attempt.id" class="attempt-card">
          <div class="score" :class="{ 'score-skip': attempt.revealed }">
            <template v-if="attempt.revealed">—<small>未作答</small></template>
            <template v-else>{{ attempt.evaluation.score }}<small>/100</small></template>
          </div>
          <div>
            <div class="attempt-head">
              <span class="message-label">问题 {{ index + 1 }}</span>
              <span v-if="attempt.revealed" class="attempt-skip">仅看参考答案</span>
              <div class="attempt-links">
                <!-- 进行中的场次不给删：后续出题的上下文会对不上，结束后再删 -->
                <n-popconfirm v-if="detail.session.status === 'completed'" @positive-click="removeAttempt(attempt)">
                  <template #trigger>
                    <n-button size="tiny" quaternary :disabled="deletingAttemptId === attempt.id" title="删除这道题的历史记录">删除</n-button>
                  </template>
                  <div class="confirm-body">
                    <p>这道题的题目、我的回答、点评与追问将一起删除，无法恢复。</p>
                  </div>
                </n-popconfirm>
              </div>
            </div>
            <h3>{{ attempt.questionTitle }}</h3>
            <template v-if="attempt.standardAnswer">
              <div class="answer-panel">
                <h4>标准答案</h4>
                <!-- eslint-disable-next-line vue/no-v-html -- markdown-it 以 html:false 渲染，已转义原始 HTML -->
                <div class="attempt-comment" v-html="renderMarkdown(attempt.standardAnswer)" />
                <OptimizeText
                  :session-id="String(route.params.id)"
                  :attempt-id="attempt.id"
                  kind="answer"
                  @optimized="reloadReport"
                />
              </div>
            </template>
            <div v-if="!attempt.revealed" class="reply-panel">
              <h4>我的回答</h4>
              <p>{{ attempt.rawAnswer }}</p>
            </div>
            <details v-if="!attempt.revealed" class="fold" :open="detail.session.settings?.full">
              <summary class="fold-summary">面试官点评</summary>
              <!-- eslint-disable-next-line vue/no-v-html -- markdown-it 以 html:false 渲染，已转义原始 HTML -->
              <div class="attempt-comment" v-html="renderMarkdown(attempt.evaluation.comment)" />
              <OptimizeText :session-id="String(route.params.id)" :attempt-id="attempt.id" kind="evaluation" @optimized="reloadReport" />
            </details>
            <!-- 追问挂在这道题下面：第一层看全部问题，点开某条再看面试官回应 -->
            <details v-if="attempt.followups?.length" class="fold">
              <summary class="fold-summary">追问记录（{{ attempt.followups.length }} 条）</summary>
              <div class="followup-list">
                <details v-for="(item, followupIndex) in attempt.followups" :key="followupIndex" class="fold followup-item">
                  <summary class="fold-summary followup-summary">
                    <span class="followup-label">我的追问</span>
                    <span class="followup-question">{{ item.question }}</span>
                  </summary>
                  <div class="followup-reply">
                    <span class="message-label">面试官回应</span>
                    <!-- eslint-disable-next-line vue/no-v-html -- markdown-it 以 html:false 渲染，已转义原始 HTML -->
                    <div class="attempt-comment" v-html="renderMarkdown(item.answer)" />
                    <OptimizeText
                      v-if="item.id"
                      :session-id="String(route.params.id)"
                      :message-id="item.id"
                      kind="followup"
                      @optimized="reloadReport"
                    />
                  </div>
                </details>
              </div>
            </details>
          </div>
        </article>
      </div>
    </template></n-spin>
  </section>
</template>
