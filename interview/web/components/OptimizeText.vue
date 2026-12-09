<script setup lang="ts">
import { ref } from "vue";

/**
 * 「优化」入口：展开一个小面板，让用户写一句要求，交给后端二次改写这段内容。
 * 只负责收集要求与触发，改写后的文本由父组件更新。
 */
const props = defineProps<{ busy?: boolean; placeholder?: string }>();
const emit = defineEmits<{ submit: [instruction: string] }>();

const PRESETS = ["再短一点，口语一些", "补一个具体例子", "纠正不准确的地方", "换成面试现场的说法"];

const open = ref(false);
const instruction = ref("");

function toggle() {
  open.value = !open.value;
}

function close() {
  open.value = false;
  instruction.value = "";
}

function submit() {
  const text = instruction.value.trim();
  if (!text || props.busy) return;
  emit("submit", text);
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
        <button class="optimize-submit" type="button" :disabled="busy || !instruction.trim()" @click="submit">
          {{ busy ? "优化中…" : "提交" }}
        </button>
        <button class="optimize-cancel" type="button" :disabled="busy" @click="close">取消</button>
      </div>
    </div>
  </div>
</template>
