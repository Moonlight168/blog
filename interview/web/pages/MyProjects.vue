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
        <div class="eyebrow">PROJECT REVIEW</div>
        <h1>我的项目</h1>
        <p class="muted">简历里的三个项目：先记住一句话，再展开细节和可能的追问。</p>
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
          v-for="(item, index) in projects"
          :key="item.id"
          type="button"
          role="tab"
          class="project-tab"
          :class="{ active: item.id === activeProject.id }"
          :aria-selected="item.id === activeProject.id"
          @click="selectProject(item.id)"
        >
          <span class="project-tab-no">{{ String(index + 1).padStart(2, "0") }}</span>
          <span class="project-tab-main">
            <strong>{{ item.shortName }}</strong>
            <small>{{ item.badge }}</small>
          </span>
        </button>
      </div>

      <article class="project-card">
        <span class="project-badge">{{ activeProject.badge }}</span>
        <h2>{{ activeProject.name }}</h2>
        <p class="project-meta">{{ activeProject.role }} · {{ activeProject.period }}</p>
        <p class="project-summary">{{ activeProject.summary }}</p>

        <section class="project-memory">
          <span class="project-label">先记住这一句</span>
          <p>{{ activeProject.memory }}</p>
          <div class="project-keywords">
            <span v-for="keyword in activeProject.keywords" :key="keyword">{{ keyword }}</span>
          </div>
        </section>

        <section class="project-stack">
          <span class="project-label">技术栈</span>
          <div class="project-chips">
            <span v-for="tech in activeProject.stack" :key="tech">{{ tech }}</span>
          </div>
        </section>

        <section class="project-section">
          <h3 class="project-section-title">核心亮点</h3>
          <div class="project-highlights">
            <article v-for="(item, index) in activeProject.highlights" :key="item.title" class="project-highlight">
              <span class="project-highlight-no">{{ String(index + 1).padStart(2, "0") }}</span>
              <div>
                <h4>{{ item.title }}</h4>
                <p>{{ item.detail }}</p>
              </div>
            </article>
          </div>
        </section>

        <section v-if="activeProject.followups.length" class="project-section">
          <h3 class="project-section-title">可能会被追问</h3>
          <div class="project-followups">
            <article v-for="item in activeProject.followups" :key="item.question" class="project-followup">
              <h4>{{ item.question }}</h4>
              <p>{{ item.answer }}</p>
            </article>
          </div>
        </section>

        <section class="project-boundary">
          <span class="project-label">讲的时候守住边界</span>
          <p>{{ activeProject.boundary }}</p>
        </section>
      </article>
    </template>

    <div v-else class="projects-state">还没有项目内容。</div>
    <p v-if="!loading && !error && updatedAt" class="projects-updated">更新于 {{ updatedAt }}</p>
  </section>
</template>
