<script setup lang="ts">
import { ref, watch } from "vue";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

const props = defineProps<{ url: string }>();
const host = ref<HTMLDivElement>();
const error = ref("");
watch(() => props.url, async (url, _, cleanup) => {
  let stopped = false;
  let task: import("pdfjs-dist").PDFDocumentLoadingTask | undefined;
  cleanup(() => {
    stopped = true;
    void task?.destroy();
  });
  host.value?.replaceChildren();
  error.value = "";
  try {
    const pdf = await import("pdfjs-dist");
    if (stopped) return;
    pdf.GlobalWorkerOptions.workerSrc = workerUrl;
    task = pdf.getDocument(url);
    const doc = await task.promise;
    for (let i = 1; i <= doc.numPages && !stopped; i++) {
      const page = await doc.getPage(i);
      if (stopped) return;
      const canvas = document.createElement("canvas");
      const viewport = page.getViewport({ scale: 2.5 });
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      canvas.setAttribute("aria-label", "第 " + i + " 页");
      await page.render({ canvas, viewport }).promise;
      if (!stopped) host.value?.append(canvas);
      page.cleanup();
    }
  } catch (e) {
    if (!stopped) error.value = "无法显示 PDF：" + (e as Error).message;
  }
}, { immediate: true });
</script>

<template>
  <p v-if="error" class="re-error">{{ error }}</p>
  <div v-show="!error" ref="host" class="pdf-pages" />
</template>

<style scoped>
.pdf-pages { height: 100%; overflow: auto; background: #ecebe6; }
.pdf-pages :deep(canvas) { display: block; width: 100%; margin-bottom: 12px; }
.pdf-pages:empty::before { content: "正在显示 PDF…"; }
</style>
