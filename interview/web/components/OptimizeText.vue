<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useMessage } from "naive-ui";
import { api } from "../api";
import { API } from "../../shared/routes.ts";
import { renderMarkdown } from "../lib/markdown";

const props = defineProps<{
  sessionId: string;
  attemptId?: number;
  messageId?: number;
  kind: "answer" | "evaluation" | "followup";
}>();
const emit = defineEmits<{ optimized: [content: string] }>();

const PRESETS = {
  answer: ["缩成方便记忆的要点", "补一个贴题的例子", "检查事实和锚点是否准确"],
  evaluation: ["点评更简洁", "指出最关键的改进点", "语气更像真实面试"],
  followup: ["一句话说清", "换个更容易理解的说法", "补一个例子"],
};
const LABELS = { answer: "标准答案", evaluation: "点评", followup: "追问回应" };

const toast = useMessage();
const open = ref(false);
const instruction = ref("");
const busy = ref(false);
const preview = ref<{ content: string; original: string } | null>(null);
const label = computed(() => LABELS[props.kind]);
const canGenerate = computed(() => !busy.value && instruction.value.trim().length > 0);
watch(instruction, () => { preview.value = null; });

function toggle() {
  if (busy.value) return;
  open.value = !open.value;
}

function close() {
  if (busy.value) return;
  open.value = false;
  instruction.value = "";
  preview.value = null;
}

async function generate() {
  if (!canGenerate.value) return;
  busy.value = true;
  try {
    const data = await api<{ content: string; original: string }>(API.interviewOptimize(props.sessionId), {
      method: "POST",
      body: JSON.stringify({ attemptId: props.attemptId, messageId: props.messageId, target: props.kind, instruction: instruction.value.trim() }),
    });
    if (!data.content?.trim()) throw new Error("没有生成有效内容，请重试");
    preview.value = data;
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "优化失败");
  } finally {
    busy.value = false;
  }
}

async function apply() {
  if (!preview.value || busy.value) return;
  busy.value = true;
  try {
    const data = await api<{ content: string }>(API.interviewOptimize(props.sessionId), {
      method: "POST",
      body: JSON.stringify({ attemptId: props.attemptId, messageId: props.messageId, target: props.kind,
        apply: true, original: preview.value.original, content: preview.value.content }),
    });
    emit("optimized", data.content);
    toast.success(`${label.value}已更新`);
    busy.value = false;
    close();
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "应用失败，预览仍保留");
  } finally { busy.value = false; }
}
</script>

<template>
  <div class="optimize">
    <button class="optimize-trigger" type="button" :aria-expanded="open" @click="toggle">{{ open ? "收起" : `优化${label}` }}</button>
    <div v-if="open" class="optimize-panel">
      <div class="optimize-heading">优化{{ label }}<small>先预览，确认后才会替换当前内容</small></div>
      <textarea
        v-model="instruction"
        class="optimize-input"
        rows="2" maxlength="500" :disabled="busy"
        :aria-label="`优化${label}的要求`"
        placeholder="写下想修改的地方，也可以选一个快捷要求"
      />
      <div class="optimize-presets">
        <button v-for="preset in PRESETS[kind]" :key="preset" type="button" :disabled="busy" @click="instruction = preset">{{ preset }}</button>
      </div>
      <div v-if="preview" class="optimize-compare">
        <div><strong>原文</strong><div class="optimize-content" v-html="renderMarkdown(preview.original)" /></div>
        <div><strong>优化后</strong><div class="optimize-content" v-html="renderMarkdown(preview.content)" /></div>
      </div>
      <p v-if="preview && preview.content === preview.original" class="optimize-unchanged">新内容与原文相同，可以修改要求后重新生成。</p>
      <div class="optimize-actions">
        <button class="optimize-cancel" type="button" :disabled="busy" @click="close">取消</button>
        <button class="optimize-submit" type="button" :disabled="!canGenerate" @click="generate">
          {{ busy && !preview ? "生成中…" : preview ? "重新生成" : "生成预览" }}
        </button>
        <button v-if="preview" class="optimize-submit" type="button" :disabled="busy || preview.content === preview.original" @click="apply">应用修改</button>
      </div>
    </div>
  </div>
</template>
