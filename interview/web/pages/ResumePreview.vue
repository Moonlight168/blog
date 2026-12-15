<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute } from "vue-router";
import { NButton, NSelect, NSpin, useMessage } from "naive-ui";
import { api } from "../api";
import { API } from "../../shared/routes.ts";
import HtmlPreview from "../components/HtmlPreview.vue";

/**
 * 简历独立预览：HTML 与 PDF 两种渲染，默认 HTML（打开即出，不用等排版）。
 *
 * PDF 走的是和导出同一条渲染链（headless Chrome 排版），只用来核对分页与打印效果；
 * HTML 直接复用编辑页那套 iframe 预览，照片等相对路径由它换成接口地址。
 */

interface ResumeItem {
  file: string;
  name: string;
}

interface PersonGroup {
  id: string;
  label: string;
  resumes: ResumeItem[];
}

interface ResumePayload {
  people: PersonGroup[];
  file: string;
  name: string;
  html: string;
}

type Mode = "html" | "pdf";

const message = useMessage();
const route = useRoute();
const people = ref<PersonGroup[]>([]);
const person = ref("");
const file = ref("");
const name = ref("");
const html = ref("");
const mode = ref<Mode>("html");
const loading = ref(true);
const pdfLoading = ref(false);
const pdfUrl = ref("");
const error = ref("");

const personOptions = computed(() => people.value.map((group) => ({ label: group.label, value: group.id })));
const fileOptions = computed(() =>
  (people.value.find((group) => group.id === person.value)?.resumes ?? []).map((item) => ({ label: item.name, value: item.file })),
);

/** 简历列表里没有对应记录时，落到第一组的第一份，避免空预览 */
function pickDefault(data: ResumePayload): string {
  if (data.file) return data.file;
  const first = data.people.find((group) => group.resumes.length)?.resumes[0];
  return first?.file ?? "";
}

async function load(target = file.value) {
  loading.value = true;
  error.value = "";
  try {
    const query = target ? `?file=${encodeURIComponent(target)}` : "";
    const data = await api<ResumePayload>(`${API.document("resume")}${query}`);
    people.value = data.people;
    file.value = pickDefault(data);
    name.value = data.name;
    html.value = data.html;
    person.value = people.value.find((group) => group.resumes.some((item) => item.file === file.value))?.id ?? "";
    dropPdf();
  } catch (err) {
    error.value = err instanceof Error ? err.message : "读取简历失败";
  } finally {
    loading.value = false;
  }
}

function dropPdf() {
  if (pdfUrl.value) URL.revokeObjectURL(pdfUrl.value);
  pdfUrl.value = "";
}

/** PDF 按需生成：默认 HTML，切过去才排版，省掉每次打开都等 2～3 秒 */
async function renderPdf() {
  if (!html.value.trim() || pdfLoading.value) return;
  pdfLoading.value = true;
  error.value = "";
  try {
    const response = await fetch(API.documentPdf("resume"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // file 用来把图片路径钉回简历目录，html 是当前这份内容
      body: JSON.stringify({ file: file.value, html: html.value }),
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
      throw new Error(detail.error || `生成 PDF 失败（HTTP ${response.status}）`);
    }
    const blob = await response.blob();
    dropPdf();
    pdfUrl.value = `${URL.createObjectURL(blob)}#zoom=page-width`;
  } catch (err) {
    error.value = err instanceof Error ? err.message : "生成 PDF 失败";
  } finally {
    pdfLoading.value = false;
  }
}

function switchMode(next: Mode) {
  mode.value = next;
  if (next === "pdf" && !pdfUrl.value) void renderPdf();
}

function switchPerson(id: string) {
  person.value = id;
  const first = people.value.find((group) => group.id === id)?.resumes[0]?.file;
  if (first && first !== file.value) void load(first);
}

function switchFile(next: string) {
  file.value = next;
  void load(next);
}

async function refresh() {
  if (mode.value === "pdf") {
    dropPdf();
    await load(file.value);
    await renderPdf();
    message.success("已重新生成");
    return;
  }
  await load(file.value);
  message.success("已刷新");
}

onMounted(() => { void load(String(route.query.file ?? "")); });
onBeforeUnmount(dropPdf);
watch(file, () => { if (mode.value === "pdf" && !pdfUrl.value) void renderPdf(); });
</script>

<template>
  <section class="page resume-preview">
    <div class="rp-toolbar">
      <div class="re-tools">
        <span class="rp-title">简历预览</span>
        <n-select v-model:value="person" class="re-person" size="small" :options="personOptions" @update:value="switchPerson" />
        <n-select v-model:value="file" class="re-file" size="small" :options="fileOptions" @update:value="switchFile" />
      </div>
      <div class="re-tools">
        <div class="rp-modes">
          <button type="button" class="rp-mode" :class="{ active: mode === 'html' }" @click="switchMode('html')">HTML</button>
          <button type="button" class="rp-mode" :class="{ active: mode === 'pdf' }" @click="switchMode('pdf')">PDF</button>
        </div>
        <n-button size="small" :loading="loading || pdfLoading" @click="refresh">刷新</n-button>
        <router-link to="/resume"><n-button size="small">去编辑</n-button></router-link>
      </div>
    </div>

    <div class="rp-body">
      <n-spin :show="loading || pdfLoading">
        <template v-if="mode === 'html'">
          <HtmlPreview v-if="html" :html="html" :file="file" :title="name" />
          <p v-else class="re-error">{{ error || "没有可预览的简历" }}</p>
        </template>
        <template v-else>
          <iframe v-if="pdfUrl" class="rp-pdf" :src="pdfUrl" :title="name || '简历 PDF 预览'" />
          <p v-else class="re-error">{{ error || "正在生成 PDF" }}</p>
        </template>
      </n-spin>
    </div>
  </section>
</template>
