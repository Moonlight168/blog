<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";

/**
 * 对话区右下角的「回到开头 / 回到结尾」。
 *
 * 只有真正滚出可视区的那一端才显示；内容不足一屏时两端都不出现。
 * 传进来的是滚动容器本身（各种对话区都有自己的 ref），组件自己挂 scroll 监听，
 * 并用 MutationObserver 兜住「内容变长了但没触发 scroll」的情况（比如流式输出）。
 */
const props = defineProps<{ target?: HTMLElement | null }>();

/** 离底部多近算「已经在最新一条」 */
const NEAR_EDGE_PX = 24;
/**
 * 从底部往上滑出这么远才显示「回到开头」。
 * 在最底部时它没有意义，还会挡住最新一条；滑一小段只给「回到结尾」。
 */
const SHOW_TOP_AFTER_PX = 240;

const showTop = ref(false);
const showBottom = ref(false);
let observer: MutationObserver | null = null;
let resizeObserver: ResizeObserver | null = null;

function measure() {
  const el = props.target;
  if (!el) return;
  const distanceToBottom = el.scrollHeight - el.clientHeight - el.scrollTop;
  // 已经在顶部就不给「回到开头」，往上滑出一段才出现
  showTop.value = el.scrollTop > NEAR_EDGE_PX && distanceToBottom > SHOW_TOP_AFTER_PX;
  showBottom.value = distanceToBottom > NEAR_EDGE_PX;
}

function bind(el: HTMLElement | null | undefined, on: boolean) {
  if (!el) return;
  if (on) el.addEventListener("scroll", measure, { passive: true });
  else el.removeEventListener("scroll", measure);
}

function jump(where: "top" | "bottom") {
  const el = props.target;
  if (!el) return;
  el.scrollTo({ top: where === "top" ? 0 : el.scrollHeight, behavior: "smooth" });
}

function watchTarget(el: HTMLElement | null | undefined) {
  observer?.disconnect();
  observer = null;
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (!el) return;
  bind(el, true);
  // 新消息插进来不会触发 scroll，得自己盯着 DOM；拖动分栏改变高度时也一样
  observer = new MutationObserver(measure);
  observer.observe(el, { childList: true, subtree: true, characterData: true });
  resizeObserver = new ResizeObserver(measure);
  resizeObserver.observe(el);
  measure();
}

onMounted(() => watchTarget(props.target));
onBeforeUnmount(() => {
  bind(props.target, false);
  observer?.disconnect();
  observer = null;
  resizeObserver?.disconnect();
  resizeObserver = null;
});
watch(() => props.target, (next, prev) => {
  bind(prev, false);
  watchTarget(next);
});
</script>

<template>
  <div class="chat-jumps">
    <button v-if="showTop" class="chat-jump" type="button" title="回到开头" aria-label="回到开头" @click="jump('top')">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5l-7 7 1.4 1.4L11 8.8V19h2V8.8l4.6 4.6L19 12z" /></svg>
    </button>
    <button v-if="showBottom" class="chat-jump" type="button" title="回到结尾" aria-label="回到结尾" @click="jump('bottom')">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19l7-7-1.4-1.4L13 15.2V5h-2v10.2L6.4 10.6 5 12z" /></svg>
    </button>
  </div>
</template>
