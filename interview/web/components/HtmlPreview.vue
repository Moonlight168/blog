<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { API } from "../../shared/routes.ts";

/**
 * 简历 HTML 预览：整份 HTML 放进 iframe，按 A4 宽度排版后再缩到栏宽。
 *
 * 不用 v-html：简历自己带 `<style>`，塞进页面会把全局样式一起改掉；
 * iframe 天然隔离，样式和照片都按简历自己的来，跟导出的 PDF 长得一样。
 */
const props = defineProps<{ html: string; file: string; title?: string }>();

/** A4 在 96dpi 下的宽度：先按它排版再缩放，手机上看到的版式不会塌成一列 */
const PAGE_WIDTH = 794;
/** iframe 高度为 0 时量不到内容高度，先用 A4 比例撑开，再由 measure 校正 */
const A4_HEIGHT = Math.round((PAGE_WIDTH * 297) / 210);
/** 图片比 load 事件晚一拍才撑开版式，加载后补量一次高度 */
const REMEASURE_DELAY_MS = 120;

const host = ref<HTMLDivElement | null>(null);
const frame = ref<HTMLIFrameElement | null>(null);
const scale = ref(1);
const pageHeight = ref(A4_HEIGHT);

/** 相对路径的图片指向简历目录，iframe 不认识这个目录，换成接口地址 */
function assetUrl(name: string): string {
  const query = new URLSearchParams({ file: props.file, name });
  return `${API.documentAsset("resume")}?${query.toString()}`;
}

function withAssetSources(source: string): string {
  const doc = new DOMParser().parseFromString(source, "text/html");
  doc.querySelectorAll("img[src]").forEach((image) => {
    const src = image.getAttribute("src") ?? "";
    // http(s)、data:、blob: 已经是完整地址，只有相对路径需要换
    if (!src || /^(?:[a-z]+:|\/\/)/iu.test(src)) return;
    image.setAttribute("src", assetUrl(src));
  });
  // 滚动统一交给外层 .html-preview：iframe 自己一旦滚动，窄屏上就会并排冒出两条滚动条
  const style = doc.createElement("style");
  style.textContent = "html, body { overflow: hidden !important; }";
  doc.head.appendChild(style);
  return `<!DOCTYPE html>${doc.documentElement.outerHTML}`;
}

const srcdoc = computed(() => withAssetSources(props.html));

/** 栏宽变一点就重算缩放，手机上转屏后仍是整页可见 */
function fit() {
  const width = host.value?.clientWidth ?? 0;
  if (width) scale.value = width / PAGE_WIDTH;
}

function measure() {
  const doc = frame.value?.contentDocument;
  const body = doc?.body;
  if (!doc || !body) return;
  // 量 body 自己的布局高度（含上下外边距）：documentElement.scrollHeight 会被当前 iframe 高度兜底，
  // 内容变矮时缩不回去；而布局高度是小数，向上取整后 iframe 才不会因为差零点几像素再长出滚动条
  const style = doc.defaultView?.getComputedStyle(body);
  const margins = (parseFloat(style?.marginTop ?? "0") || 0) + (parseFloat(style?.marginBottom ?? "0") || 0);
  const height = Math.max(body.scrollHeight, Math.ceil(body.getBoundingClientRect().height + margins));
  // 量到 0 说明内容还没排出来，保留当前高度，免得整页塌成一条线
  if (height > 0) pageHeight.value = height;
}

/** 照片、头像比 load 事件晚到，加载完再量一次，否则底部会被截掉 */
function remeasureOnImages() {
  frame.value?.contentDocument?.querySelectorAll("img").forEach((image) => {
    if (!image.complete) image.addEventListener("load", measure, { once: true });
  });
}

/** 内容排版后还会变（字体就位、图片撑开），跟着 body 的高度走，避免底部被裁或又多出滚动条 */
function observeContent() {
  contentObserver?.disconnect();
  const doc = frame.value?.contentDocument;
  if (!doc?.body) return;
  contentObserver = new ResizeObserver(() => measure());
  contentObserver.observe(doc.body);
  void doc.fonts?.ready.then(() => measure());
}

function onLoad() {
  fit();
  measure();
  observeContent();
  remeasureOnImages();
  window.setTimeout(measure, REMEASURE_DELAY_MS);
}

let observer: ResizeObserver | undefined;
let contentObserver: ResizeObserver | undefined;

onMounted(() => {
  fit();
  if (!host.value) return;
  observer = new ResizeObserver(() => fit());
  observer.observe(host.value);
});

onBeforeUnmount(() => {
  observer?.disconnect();
  contentObserver?.disconnect();
});
</script>

<template>
  <div ref="host" class="html-preview">
    <div class="html-preview-stage" :style="{ width: `${PAGE_WIDTH * scale}px`, height: `${pageHeight * scale}px` }">
      <iframe
        ref="frame"
        class="html-preview-frame"
        :style="{ width: `${PAGE_WIDTH}px`, height: `${pageHeight}px`, transform: `scale(${scale})` }"
        :srcdoc="srcdoc"
        :title="title ?? '简历预览'"
        @load="onLoad"
      />
    </div>
  </div>
</template>

<style scoped>
.html-preview { width: 100%; height: 100%; overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; background: #ecebe6; }
.html-preview-stage { margin: 0 auto; }
/* 预览是静态稿：滚轮和触摸直接落在外层容器上，不交给 iframe，手机上才不会出现「双滚动条」 */
.html-preview-frame { display: block; border: 0; background: #fff; transform-origin: top left; pointer-events: none; }
</style>
