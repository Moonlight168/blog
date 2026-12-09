<script setup lang="ts">
import { computed, ref } from "vue";
import { useMessage } from "naive-ui";
import { api } from "../api";
import { API } from "../../shared/routes.ts";

/**
 * 「优化」入口：展开一个小面板，写一句要求交给后端二次改写。
 * 请求、提示、清空都在组件内完成；成功后把新正文抛给父组件刷新。
 */
const props = defineProps<{
  sessionId: string;
  /** 历史详情里按作答记录优化标准答案 */
  attemptId?: number;
  /** 聊天里按消息优化标准答案 / 追问回应 */
  messageId?: number;
  placeholder?: string;
}>();
const emit = defineEmits<{ optimized: [content: string] }>();

/** 只留最常用的两个快捷要求 */
const PRESETS = ["再短一点，口语一些", "补一个具体例子"];

const toast = useMessage();
const open = ref(false);
const instruction = ref("");
const busy = ref(false);
const canSubmit = computed(() => !busy.value && instruction.value.trim().length > 0);

function toggle() {
  open.value = !open.value;
}

function close() {
  open.value = false;
  instruction.value = "";
}

async function submit() {
  if (!canSubmit.value) return;
  busy.value = true;
  try {
    const data = await api<{ content: string }>(API.interviewOptimize(props.sessionId), {
      method: "POST",
      body: JSON.stringify({ attemptId: props.attemptId, messageId: props.messageId, instruction: instruction.value.trim() }),
    });
    emit("optimized", data.content);
    toast.success("已按你的要求优化");
    close();
  } catch (error) {
    // 失败保留输入，方便改一改再提交
    toast.error(error instanceof Error ? error.message : "优化失败");
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="optimize">
    <button class="optimize-trigger" type="button" @click="toggle">{{ open ? "收起优化" : "优化这段内容" }}</button>
    <div v-if="open" class="optimize-panel">
      <textarea
        v-model="instruction"
        class="optimize-input"
        rows="2"
        :placeholder="placeholder || '想怎么改？比如：再简洁一点、补一个例子、这句话不准确'"
      />
      <div class="optimize-presets">
        <button v-for="preset in PRESETS" :key="preset" type="button" @click="instruction = preset">{{ preset }}</button>
      </div>
      <div class="optimize-actions">
        <button class="optimize-submit" type="button" :disabled="!canSubmit" @click="submit">
          {{ busy ? "优化中…" : "提交" }}
        </button>
        <button class="optimize-cancel" type="button" :disabled="busy" @click="close">取消</button>
      </div>
    </div>
  </div>
</template>
