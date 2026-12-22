<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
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
}

onMounted(load);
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
            <li v-for="item in activeProject.resume.responsibilities" :key="item">{{ item }}</li>
          </ol>
        </section>

        <section v-if="activeProject.summary" class="project-section">
          <h3 class="project-section-title">项目概览</h3>
          <p class="project-summary">{{ activeProject.summary }}</p>
        </section>

        <section v-for="section in activeProject.sections" :key="section.title" class="project-section">
          <h3 class="project-section-title">{{ section.title }}</h3>
          <dl class="project-features">
            <div v-for="feature in section.features" :key="feature.title" class="project-feature">
              <dt>{{ feature.title }}</dt>
              <dd>{{ feature.detail }}</dd>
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
