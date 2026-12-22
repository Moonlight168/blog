/** 列表卡片和详情头部共用这些格式化，避免两处显示不一致。 */
import { elapsedMs, type InterviewTiming } from "../../shared/timer.ts";

/** Java + Java/JVM.md → Java-JVM */
export function topicLabel(series: string, chapterPath: string) {
  const chapter = (chapterPath ?? "").split("/").pop() ?? "";
  return chapter ? `${series}-${chapter.replace(/\.md$/i, "")}` : series;
}

/** …/jobs/层次智慧生物-AI应用开发工程师.md → 层次智慧生物-AI应用开发工程师 */
export function jobLabel(jdPath: string) {
  const file = (jdPath ?? "").split(/[\\/]/).pop() ?? "";
  return file.replace(/\.[^.]+$/, "");
}

/** 简历深挖的聚焦方向，与面试配置里的下拉文案保持一致 */
export function focusLabel(focus: string) {
  if (focus === "mixed") return "综合";
  return focus === "project" ? "项目" : "技能";
}

/** 与 server/modules/interview/interviewer.ts 的 RESUME_DEEP_DIVE_NAME 保持一致 */
const RESUME_DEEP_DIVE_NAME = "简历深挖";

/**
 * 模拟面试的卡片标题：
 * 选了目标岗位 → 岗位定制 - 岗位名；没选或选的就是「简历深挖」→ 简历深挖 - 方向。
 * 其他模式（技术面 / 编码 / 书面测评 / 人事）仍按知识分类拼。
 */
export function sessionLabel(row: { series: string; chapterPath: string; mode?: string; jdPath?: string; resumeFocus?: string;
  settings?: { level?: string; full?: boolean; codingType?: string; codingDifficulty?: string } | null }) {
  const levels: Record<string, string> = { intern: "入门", junior: "初级", mid: "中级", senior: "高级" };
  const modes: Record<string, string> = { jd: "简历问答", hr: "人事面试", coding: "编码面试", written: "书面测评", interview: "技术面试" };
  const job = jobLabel(row.jdPath ?? "");
  const focus = row.resumeFocus === "mixed" ? "技能与项目" : row.resumeFocus === "project" ? "项目经历" : "专业技能";
  const difficulty: Record<string, string> = { easy: "简单", medium: "中等", hard: "困难" };
  const content = row.mode === "coding" ? (row.settings?.full ? "算法与 SQL" : [
    row.settings?.codingType === "sql" ? "SQL" : "算法", difficulty[row.settings?.codingDifficulty ?? "easy"],
  ].join(" · ")) : row.mode === "jd" ? (job && job !== RESUME_DEEP_DIVE_NAME ? job : focus)
    : job || (row.settings?.full || row.mode === "hr" ? "" : topicLabel(row.series, row.chapterPath));
  return [modes[row.mode ?? ""] ?? "面试", levels[row.settings?.level ?? "junior"], content].filter(Boolean).join(" · ");
}

/** …/resume/zhangsan/张三-Java后端.html → zhangsan-张三-Java后端（去掉文件后缀） */
export function resumeLabel(resumePath: string) {
  const parts = (resumePath ?? "").split(/[\\/]/).filter(Boolean);
  if (!parts.length) return "未记录简历";
  const file = parts.at(-1)?.replace(/\.[^.]+$/, "") ?? "";
  const dir = parts.length > 1 ? parts.at(-2) : "";
  return dir && dir !== file ? `${dir}-${file}` : file;
}

/** 人员目录（用于筛选） */
export function personLabel(resumePath: string) {
  const parts = (resumePath ?? "").split(/[\\/]/).filter(Boolean);
  return parts.length > 1 ? (parts.at(-2) ?? "") : "";
}

export function durationLabel(minutes: number) {
  return minutes ? `${minutes} 分钟` : "";
}

export function timeLabel(iso: string) {
  return iso ? new Date(iso).toLocaleString("zh-CN") : "";
}

const rangeDate = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "numeric", day: "numeric" });
const rangeDay = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric" });
const rangeClock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

export function timeRangeLabel(startedAt: string, endedAt?: string | null) {
  const start = new Date(startedAt);
  if (!Number.isFinite(start.getTime())) return "未记录";
  const startDate = rangeDate.format(start);
  const startLabel = `${startDate} ${rangeClock.format(start)}`;
  const end = endedAt ? new Date(endedAt) : null;
  if (!end || !Number.isFinite(end.getTime())) return `${startLabel} 起`;

  const endDate = rangeDate.format(end);
  const date = endDate === startDate ? ""
    : `${end.getFullYear() === start.getFullYear() ? rangeDay.format(end) : endDate} `;
  return `${startLabel} → ${date}${rangeClock.format(end)}`;
}

/** 本场分数一行：场均 X/100 · N 题 · 已归档 M */
export function statLabel(averageScore: number | null, questionCount: number, archivedCount: number) {
  const score = averageScore === null ? "暂无评分" : `场均 ${averageScore}/100`;
  return `${score} · ${questionCount} 题 · 已归档 ${archivedCount}`;
}

/**
 * 评分档位——⚠️ 必须与 interview/prompts/interview/rules.md 里的「评分标准」保持一致。
 * 那边是给模型看的规则（随规则快照注入提示词），这边只是给界面展示用的副本。
 * 改档位时两处都要改，否则界面显示的档位会和实际评分口径对不上。
 */
export interface ScoreBand { min: number; range: string; label: string; hint: string }
export const SCORE_BANDS: ScoreBand[] = [
  { min: 90, range: "90–100", label: "完全答对", hint: "核心问题答清楚，达到当前岗位等级对这道题的要求" },
  { min: 70, range: "70–89", label: "基本答对", hint: "核心方向正确，有一个值得补充的关键点" },
  { min: 50, range: "50–69", label: "答到一半", hint: "答到相关部分，主要结论或原因有缺口" },
  { min: 30, range: "30–49", label: "答偏了", hint: "提到了相关概念，核心判断有误或含糊" },
  { min: 1, range: "1–29", label: "基本没答上来", hint: "有少量有效信息" },
  { min: 0, range: "0", label: "完全没答", hint: "没有可评估的回答，例如只说不会" },
];

export function elapsedLabel(session: InterviewTiming): string {
  const minutes = Math.floor(elapsedMs(session) / 60_000);
  if (minutes < 1) return "不足 1 分钟";
  const hours = Math.floor(minutes / 60);
  return [hours ? `${hours} 小时` : "", minutes % 60 ? `${minutes % 60} 分钟` : ""].filter(Boolean).join(" ");
}

export function interviewCounts(row: { questionCount: number; answeredCount: number; viewedCount: number; unansweredCount: number }) {
  return `出题 ${row.questionCount} · 已答 ${row.answeredCount} · 仅看参考答案 ${row.viewedCount} · 未作答 ${row.unansweredCount}`;
}
