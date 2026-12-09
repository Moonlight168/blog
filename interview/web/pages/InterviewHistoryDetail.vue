<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { NButton, NPopconfirm, NSpin, useMessage } from "naive-ui";
import { api } from "../api";
import { renderMarkdown } from "../lib/markdown";
import OptimizeText from "../components/OptimizeText.vue";
import { durationLabel, resumeLabel, statLabel, timeLabel, topicLabel } from "../lib/format";
import type { Message, Session } from "../../shared/types.ts";
import { API } from "../../shared/routes.ts";

const route = useRoute(); const loading = ref(true);
const router = useRouter();
const message = useMessage();
const refilingId = ref<number | null>(null);
const deleting = ref(false);
/** 正在删的那道题，用来禁用按钮防重复点击 */
const deletingAttemptId = ref<number | null>(null);
/** 正在优化的那一块：attempt 记成 a<id>，追问消息记成 m<id> */
const optimizingKey = ref<string | null>(null);

/** 二次优化标准答案或追问回应：只改本场记录，已归档题库不动 */
async function optimize(target: { attemptId?: number; messageId?: number }, instruction: string) {
  const key = target.attemptId ? `a${target.attemptId}` : `m${target.messageId}`;
  if (optimizingKey.value) return;
  optimizingKey.value = key;
  try {
    await api(API.interviewOptimize(String(route.params.id)), {
      method: "POST",
      body: JSON.stringify({ ...target, instruction }),
    });
    // 重新拉一次，标准答案与追问都以服务端为准
    detail.value = await api(API.interviewReport(String(route.params.id)));
    message.success("已按你的要求优化");
  } catch (error) {
    message.error(error instanceof Error ? error.message : "优化失败");
  } finally {
    optimizingKey.value = null;
  }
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
  historyUrl: string | null; sourcePath: string | null; knowledgeUrl: string | null;
  followups?: FollowupExchange[];
}
const detail = ref<{
  session: Session; messages: Message[]; attempts: Attempt[];
  docsBaseUrl: string; questionCount: number; archivedCount: number; averageScore: number | null;
}>();

/** 补录这道题进知识库（归档时被跳过的题）。 */
async function refile(attempt: Attempt) {
  const current = detail.value;
  if (!current) return;
  refilingId.value = attempt.id;
  try {
    await api(
      API.interviewArchiveAnswer(String(route.params.id), attempt.id), { method: "POST" });
    // 重新读取服务端的归档状态与锚点链接，补录成功后不用刷新页面。
    detail.value = await api(API.interviewReport(String(route.params.id)));
    message.success("已补录进知识库");
  } catch (error) {
    message.error(error instanceof Error ? error.message : "补录失败");
  } finally { refilingId.value = null; }
}
// 结束时生成的总评存在消息里，之前拿回来了却没渲染
const summary = computed(() => detail.value?.messages.find((message) => message.kind === "summary")?.content ?? "");

/** 题里的链接写的是文档站路径（.md），VuePress 实际渲染成 .html */
function docsLink(url: string | null) {
  const base = detail.value?.docsBaseUrl;
  return url && base ? `${base}${url.replace(/\.md(?=#|$)/, ".html")}` : "";
}
/** JD 的文件名（去掉路径与后缀），和简历的显示口径一致 */
function jdLabel(jdPath: string) {
  return (jdPath ?? "").split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") ?? "";
}

/** 服务端已经拼好带锚点的相对 URL（/series/knowledge/…​.html#锚点），这里只补基址 */
function knowledgeLink(url: string | null) {
  const base = detail.value?.docsBaseUrl;
  return url && base ? `${base}${url}` : "";
}

onMounted(async () => { try { detail.value = await api(API.interviewReport(String(route.params.id))); } finally { loading.value = false; } });
</script>

<template>
  <section class="page detail-page"><router-link to="/history"><n-button quaternary>← 返回历史</n-button></router-link>
    <n-spin :show="loading"><template v-if="detail">
      <div class="detail-hero">
        <div>
          <div class="eyebrow">INTERVIEW REVIEW</div>
          <h1>{{ topicLabel(detail.session.series, detail.session.chapterPath) }}</h1>
          <p>
            {{ resumeLabel(detail.session.resumePath) }}<span v-if="detail.session.durationMinutes"> · {{ durationLabel(detail.session.durationMinutes) }}</span>
            · {{ timeLabel(detail.session.startedAt) }}
          </p>
          <p v-if="detail.session.jdPath" class="hero-jd">目标岗位：{{ jdLabel(detail.session.jdPath) }}</p>
        </div>
        <div class="hero-actions">
          <span class="hero-stat">{{ statLabel(detail.averageScore, detail.questionCount, detail.archivedCount) }}</span>
          <n-popconfirm @positive-click="removeSession">
            <template #trigger>
              <button class="hero-delete" :disabled="deleting" title="删除本场历史记录">删除本场记录</button>
            </template>
            <div class="confirm-body">
              <p>本场记录将删除，无法恢复。</p>
              <p>已归档的题目不受影响。</p>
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
        <article v-for="(attempt, index) in detail.attempts" :key="index" class="attempt-card">
          <div class="score" :class="{ 'score-skip': attempt.revealed }">
            <template v-if="attempt.revealed">—<small>未作答</small></template>
            <template v-else>{{ attempt.evaluation.score }}<small>/100</small></template>
          </div>
          <div>
            <div class="attempt-head">
              <span class="message-label">问题 {{ index + 1 }}</span>
              <span v-if="attempt.revealed" class="attempt-skip">参考答案 · 未作答</span>
              <div class="attempt-links">
                <template v-if="attempt.historyUrl || attempt.knowledgeUrl">
                  <a v-if="attempt.historyUrl" class="review-link" :href="docsLink(attempt.historyUrl)" target="_blank" rel="noreferrer">答题历史</a>
                  <a v-if="attempt.knowledgeUrl" class="review-link" :href="knowledgeLink(attempt.knowledgeUrl)" target="_blank" rel="noreferrer">知识库</a>
                </template>
                <!-- 只是看了答案，没作答就不存在「补录」这回事 -->
                <template v-else-if="!attempt.revealed">
                  <span class="attempt-unfiled">这题未进知识库</span>
                  <n-button size="tiny" :loading="refilingId === attempt.id" @click="refile(attempt)">再次归档</n-button>
                </template>
                <!-- 进行中的场次不给删：后续出题的上下文会对不上，结束后再删 -->
                <n-popconfirm v-if="detail.session.status === 'completed'" @positive-click="removeAttempt(attempt)">
                  <template #trigger>
                    <n-button size="tiny" quaternary :disabled="deletingAttemptId === attempt.id" title="删除这道题的历史记录">删除</n-button>
                  </template>
                  <div class="confirm-body">
                    <p>这道题的题目、我的回答、点评与追问将一起删除，无法恢复。</p>
                    <p>已归档的题库与答题历史不受影响。</p>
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
                  :busy="optimizingKey === 'a' + attempt.id"
                  placeholder="想怎么改？比如：再简洁一点、补一个例子、这句话不准确"
                  @submit="optimize({ attemptId: attempt.id }, $event)"
                />
              </div>
            </template>
            <div v-if="!attempt.revealed" class="reply-panel">
              <h4>我的回答</h4>
              <p>{{ attempt.rawAnswer }}</p>
            </div>
            <!-- 点评默认收起，需要时展开对照 -->
            <details v-if="!attempt.revealed" class="fold">
              <summary class="fold-summary">面试官点评</summary>
              <!-- eslint-disable-next-line vue/no-v-html -- markdown-it 以 html:false 渲染，已转义原始 HTML -->
              <div class="attempt-comment" v-html="renderMarkdown(attempt.evaluation.comment)" />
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
                      :busy="optimizingKey === 'm' + item.id"
                      placeholder="想怎么改？比如：再简洁一点、换个说法"
                      @submit="optimize({ messageId: item.id }, $event)"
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
