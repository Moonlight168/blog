<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from "vue";
import { api } from "../api";
import { API } from "../../shared/routes";
import type { ProjectNote, ProjectNotesPayload } from "../../shared/types";

const projects = ref<ProjectNote[]>([]);
const updatedAt = ref("");
const loading = ref(true);
const error = ref("");
const activeId = ref("");

const activeProject = computed(() => projects.value.find((item) => item.id === activeId.value) ?? projects.value[0] ?? null);

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
}

function selectProject(id: string): void {
  activeId.value = id;
}

async function openLinkedDetail(): Promise<void> {
  const target = window.location.hash.slice(1);
  if (!target) return;
  const project = projects.value.find((item) =>
    item.sections?.some((section) => section.features.some((feature) => feature.id === target)),
  );
  if (!project) return;
  selectProject(project.id);
  await nextTick();
  const detail = document.getElementById(target);
  detail?.focus({ preventScroll: true });
  detail?.scrollIntoView({ block: "start" });
}

async function load(): Promise<void> {
  loading.value = true;
  error.value = "";
  try {
    const data = await api<ProjectNotesPayload>(API.projects);
    projects.value = data.projects;
    updatedAt.value = formatDate(data.updatedAt);
    if (!projects.value.some((item) => item.id === activeId.value)) activeId.value = projects.value[0]?.id ?? "";
  } catch (err) {
    error.value = (err as Error).message;
  } finally {
    loading.value = false;
  }
  if (!error.value) await openLinkedDetail();
}

onMounted(() => {
  window.addEventListener("hashchange", openLinkedDetail);
  void load();
});
onUnmounted(() => window.removeEventListener("hashchange", openLinkedDetail));
</script>

<template>
  <section class="page projects-page">
    <div class="page-title">
      <div>
        <h1>我的项目</h1>
      </div>
    </div>

    <div v-if="loading" class="projects-state">正在读取项目内容…</div>
    <div v-else-if="error" class="projects-state projects-state-error">
      <p>{{ error }}</p>
      <button type="button" class="projects-retry" @click="load">重新加载</button>
    </div>

    <template v-else-if="activeProject">
      <div class="project-tabs" role="tablist" aria-label="选择项目">
        <button
          v-for="item in projects"
          :key="item.id"
          type="button"
          role="tab"
          class="project-tab"
          :class="{ active: item.id === activeProject.id }"
          :aria-selected="item.id === activeProject.id"
          @click="selectProject(item.id)"
        >
          <strong>{{ item.shortName }}</strong>
        </button>
      </div>

      <article class="project-card">
        <h2>{{ activeProject.name }}</h2>

        <section v-if="activeProject.resume" class="project-section">
          <h3 class="project-section-title">简历中的项目描述</h3>
          <p v-if="activeProject.resume.description" class="project-resume-description">{{ activeProject.resume.description }}</p>
          <ol v-if="activeProject.resume.responsibilities.length" class="project-resume-responsibilities">
            <li v-for="item in activeProject.resume.responsibilities" :key="item">
              <a v-if="activeProject.resume.detailLinks?.[item]" :href="'#' + activeProject.resume.detailLinks[item]">{{ item }}</a>
              <template v-else>{{ item }}</template>
            </li>
          </ol>
        </section>

        <section v-if="activeProject.summary" class="project-section">
          <h3 class="project-section-title">项目概览</h3>
          <p class="project-summary">{{ activeProject.summary }}</p>
        </section>

        <section v-for="section in activeProject.sections" :key="section.title" class="project-section">
          <h3 class="project-section-title">{{ section.title }}</h3>
          <dl class="project-features">
            <div v-for="feature in section.features" :key="feature.title" :id="feature.id" :tabindex="feature.id ? -1 : undefined" class="project-feature">
              <dt>{{ feature.title }}</dt>
              <dd v-if="feature.background || feature.requirement" class="project-feature-detail">
                <p v-if="feature.background"><strong>背景</strong> {{ feature.background }}</p>
                <p v-if="feature.requirement"><strong>需求</strong> {{ feature.requirement }}</p>
                <p><strong>实现</strong> {{ feature.detail }}</p>
              </dd>
              <dd v-else>{{ feature.detail }}</dd>
            </div>
          </dl>
        </section>

        <section v-if="activeProject.sources?.length" class="project-section">
          <h3 class="project-section-title">项目资料</h3>
          <ul class="project-sources">
            <li v-for="source in activeProject.sources" :key="source">{{ source }}</li>
          </ul>
        </section>
      </article>
    </template>

    <div v-else class="projects-state">还没有项目内容。</div>
    <p v-if="!loading && !error && updatedAt" class="projects-updated">更新于 {{ updatedAt }}</p>
  </section>
</template>
