<script setup lang="ts">
import { computed, h, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { interviewCommand } from "../../shared/questions.ts";
import { elapsedMs, PRESENCE_INTERVAL_MS, timerLabel } from "../../shared/timer.ts";
import { NButton, NRadioButton, NRadioGroup, NCard, NEmpty, NInput, NModal, NSelect, NSpin, NSwitch, NTag, useMessage } from "naive-ui";
import { api, apiStream } from "../api";
import { renderMarkdown } from "../lib/markdown";
import { SILENT_PEAK_THRESHOLD, findSystemDefaultInput, peakAmplitude, stripDefaultPrefix } from "../lib/audio";
import type { Chapter, Message, ResumeFocus, Session, TopicSeries } from "../../shared/types.ts";
import { API } from "../../shared/routes.ts";
import { useSpeechSynthesis } from "../composables/useSpeechSynthesis";
import { jobLabel, personLabel } from "../lib/format";
import { clearAutoPaused, isAutoPaused, markAutoPaused, trackAutoPause, waitForAutoPause } from "../lib/auto-pause";
import { EVENT } from "../../shared/events.ts";
import ChatJumps from "../components/ChatJumps.vue";
import OptimizeText from "../components/OptimizeText.vue";

const toast = useMessage();
const router = useRouter();
// 模型输出一律按 markdown 渲染（含中文紧贴加粗的处理，见 web/markdown.ts）
const loading = ref(true);
const sending = ref(false);
const starting = ref(false);
/** 哪个按钮触发的请求：加载动画要回自己那个按钮，不能都挂在「发送」上 */
const pendingAction = ref<"" | "next" | "end" | "reveal" | "send">("");
const aiStage = ref("");
const activeRequest = ref<{ turnId: string; controller: AbortController } | null>(null);
/** 用户点了「停止生成」：等待服务端收尾的轮询要停下来 */
const stopRequested = ref(false);
const resumeDir = ref("");
const savingDir = ref(false);
/** 服务器没有图形界面时，隐藏「浏览」，直接手填路径 */
const pathPickerEnabled = ref(true);
const resumes = ref<{ name: string; path: string; dir: string }[]>([]);
const jobs = ref<{ name: string; path: string }[]>([]);
const resumeGroup = ref("");
const jdPath = ref("");
// 目标岗位只在「岗位定制」模式下用得上，其它模式一律为空
const jdOptions = computed(() => jobs.value.filter((job) => jobLabel(job.path) !== "简历深挖").map((job) => ({ label: job.name, value: job.path })));
/** 岗位定制下简历侧的聚焦方向：技能或项目，默认技能 */
const resumeFocus = ref<ResumeFocus>("skill");
const RESUME_FOCUS_OPTIONS = [
  { label: "综合 · 技能与项目", value: "mixed" },
  { label: "专业技能", value: "skill" },
  { label: "项目经历", value: "project" },
];
const topics = ref<TopicSeries[]>([]);
const asrAvailable = ref(false);
/** 语音识别引擎：browser = 浏览器内置（边说边出字）；model = 硅基流动转写（松手后出字） */
const voiceEngine = ref<"browser" | "model">("browser");
const resumePath = ref("");
const series = ref("");
const chapterPath = ref("");
const mode = ref("interview");
const full = ref(false);
const codingType = ref<"algorithm" | "sql">("algorithm");
const codingDifficulty = ref<"easy" | "medium" | "hard">("easy");
const sessionRound = computed(() => messages.value.reduce((round, message) => Math.max(round, questionMeta(message)?.focus?.round ?? 1), 1));
const level = ref("junior");
const project = ref("mixed");
const adaptive = ref(true);
const autoNext = ref(false);
const LEVEL_OPTIONS = [
  { label: "入门 · 实习生", value: "intern" }, { label: "初级", value: "junior" },
  { label: "中级", value: "mid" }, { label: "高级", value: "senior" },
];
const PROJECT_OPTIONS = [
  { label: "综合", value: "mixed" }, { label: "真实性验证", value: "facts" },
  { label: "技术深挖", value: "technical" },
];
const settings = computed(() => ({ full: full.value, autoArchive: false, codingType: codingType.value, codingDifficulty: codingDifficulty.value, level: level.value,
  project: showProjectFocus.value ? project.value : "mixed", adaptive: adaptive.value, autoNext: autoNext.value }));
const session = ref<Session | null>(null);
const messages = ref<Message[]>([]);
const draft = ref("");
const chat = ref<HTMLElement>();
const now = ref(Date.now());
const resumeActionAt = ref<number | null>(null);
let timer: number | undefined;
let presenceTimer: number | undefined;
let presenceInFlight = false;
let disposed = false;

const chapters = computed<Chapter[]>(() => topics.value.find((item) => item.name === series.value)?.chapters ?? []);
const MODE_OPTIONS = [
  { label: "技术面试", value: "interview" }, { label: "编码面试", value: "coding" },
  { label: "书面测评", value: "written" }, { label: "人事面试", value: "hr" },
];
const practiceModeOptions = [...MODE_OPTIONS, { label: "简历问答", value: "jd" }];
const selectedMode = computed(() => full.value && mode.value === "jd" ? "interview" : mode.value);
const jdMode = computed(() => selectedMode.value === "jd");
const selectedJob = computed(() => {
  const path = session.value && !finished.value ? session.value.jdPath ?? "" : jdPath.value;
  return jobLabel(path) === "简历深挖" ? "" : path;
});
const displayJobOptions = computed(() => withSessionOption(jdOptions.value, selectedJob.value, jobLabel(selectedJob.value)));
const showResumeFocus = computed(() => !full.value && jdMode.value && !selectedJob.value);
const showProjectFocus = computed(() => showResumeFocus.value && resumeFocus.value === "project");
const showKnowledgeScope = computed(() => !full.value && !jdMode.value && !["hr", "coding"].includes(selectedMode.value));
const ALL_CHAPTERS = "__all__";
const chapterOptions = computed(() => [
  { label: "全部", value: ALL_CHAPTERS },
  ...chapters.value.map((chapter) => ({ label: chapter.name, value: chapter.path })),
]);

/**
 * 会话头标题。章节为空时不能再按 `${series} · ${chapter}` 拼——那会留下一个孤零零的「·」
 * （岗位定制一直有这毛病）。空章节分两种，读法不同：岗位定制是「分类即模式」，
 * 而选「全部」是「这个分类下哪一章都可能」，所以补个「全部」说清楚。
 */
const sessionTitle = computed(() => {
  const current = session.value;
  if (!current) return "等待开始";
  if (current.settings?.full) return current.jdPath ? `完整模拟 · ${jobLabel(current.jdPath)}` : "完整模拟";
  if (current.mode === "jd" && current.jdPath && jobLabel(current.jdPath) !== "简历深挖") {
    return `岗位定制 · ${jobLabel(current.jdPath)}`;
  }
  const chapter = current.chapterPath ? (current.chapterPath.split("/").at(-1)?.replace(".md", "") ?? "") : "";
  if (chapter) return `${current.series} · ${chapter}`;
  return current.mode === "jd" ? current.series : `${current.series} · 全部`;
});
// 简历按一级子目录（每个人一个目录）分组，先选目录再看该目录下的简历
const resumeGroups = computed(() => [...new Set(resumes.value.map((item) => item.dir))]);
const displayResumePath = computed(() => session.value && !finished.value ? session.value.resumePath : resumePath.value);
const displayResumeGroup = computed(() => session.value && !finished.value
  ? resumes.value.find((item) => item.path === displayResumePath.value)?.dir || personLabel(displayResumePath.value)
  : resumeGroup.value);
const displayResumeGroups = computed(() => withSessionOption(
  resumeGroups.value.map((name) => ({ label: name, value: name })), displayResumeGroup.value, displayResumeGroup.value,
));
const visibleResumes = computed(() => (resumeGroup.value ? resumes.value.filter((item) => item.dir === resumeGroup.value) : resumes.value));
// 只列 HTML 简历本体，显示名去掉后缀（如「张三-Java后端(AI应用)-27届」）
const visibleResumeOptions = computed(() => visibleResumes.value.map((item) => ({
  label: (item.name.split("/").slice(1).join("/") || item.name).replace(/\.[^.]+$/, ""),
  value: item.path,
})));
const displayResumeOptions = computed(() => withSessionOption(visibleResumeOptions.value, displayResumePath.value,
  displayResumePath.value?.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") ?? ""));

function withSessionOption(options: { label: string; value: string }[], value: string, label: string) {
  if (!session.value || finished.value || !value || options.some((option) => option.value === value)) return options;
  return [...options, { value, label: label || value }];
}

/** 目录变化或重扫后，保证「目录」和「已选简历」都落在有效值上；preferred 是要优先恢复的简历。 */
function syncResumeSelection(preferred?: string) {
  if (!resumeGroups.value.includes(resumeGroup.value)) resumeGroup.value = resumeGroups.value[0] ?? "";
  const target = preferred ?? resumePath.value;
  resumePath.value = visibleResumes.value.some((item) => item.path === target)
    ? target
    : (visibleResumes.value[0]?.path ?? "");
}

/** 上次选好的简历 / 章节 / 形式 / JD，避免每次打开配置面板都重选一遍。 */
interface SetupPrefs {
  resumeGroup?: string; resumePath?: string; series?: string;
  chapterPath?: string; mode?: string; settings?: Partial<typeof settings.value>; jdPath?: string; resumeFocus?: ResumeFocus;
  autoSpeak?: boolean; speakRate?: number; voiceEngine?: string;
}
const PREFS_KEY = "interview-setup";
function loadPrefs(): SetupPrefs {
  try { return JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}") as SetupPrefs; }
  catch { return {}; }
}
function savePrefs() {
  const prefs: SetupPrefs = {
    resumeGroup: resumeGroup.value, resumePath: resumePath.value, series: series.value,
    chapterPath: chapterPath.value, mode: mode.value, settings: settings.value,
    jdPath: jdPath.value, resumeFocus: resumeFocus.value, autoSpeak: autoSpeak.value, speakRate: speakRate.value, voiceEngine: voiceEngine.value,
  };
  localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
}
const active = computed(() => session.value?.status === "active");
const paused = computed(() => session.value?.status === "paused");
/** 已结束（既不是进行中也不是暂停中）；localStorage 清理与「开始新面试」都只看它 */
const finished = computed(() => !!session.value && !active.value && !paused.value);
/** 左侧在结束后用于配置下一场，右侧仍保留本场记录。 */
const locked = computed(() => active.value || paused.value || starting.value);
const timerPaused = computed(() => paused.value && resumeActionAt.value === null);
const statusText = computed(() => (active.value ? "进行中" : timerPaused.value ? "已暂停" : paused.value ? "继续中" : "已结束"));
const statusType = computed(() => (active.value ? "success" : paused.value ? "warning" : "default"));
const timerText = computed(() => {
  const elapsed = session.value ? elapsedMs(session.value, now.value) : 0;
  const resumed = paused.value && resumeActionAt.value !== null ? Math.max(0, now.value - resumeActionAt.value) : 0;
  return timerLabel(elapsed + resumed);
});

async function loadBootstrap() {
  loading.value = true;
  try {
    const data = await api<{ resumeDir: string; resumes: typeof resumes.value; jobs: typeof jobs.value; topics: TopicSeries[]; embeddingEnabled: boolean; asrEnabled?: boolean; pathPickerEnabled?: boolean }>(API.settings);
    resumeDir.value = data.resumeDir; resumes.value = data.resumes; jobs.value = data.jobs ?? []; topics.value = data.topics;
    pathPickerEnabled.value = data.pathPickerEnabled !== false;
    asrAvailable.value = Boolean(data.asrEnabled);

    // 恢复上次的选择；只有失效了（简历被删、章节改名、JD 被删）才退回第一项
    const prefs = loadPrefs();
    resumeGroup.value = resumeGroups.value.includes(prefs.resumeGroup ?? "") ? (prefs.resumeGroup ?? "") : (resumeGroups.value[0] ?? "");
    syncResumeSelection(prefs.resumePath || undefined);
    jdPath.value = jobs.value.some((job) => job.path === prefs.jdPath) ? (prefs.jdPath ?? "") : "";
    // 老配置没有练习内容时仍回落到技能
    resumeFocus.value = prefs.resumeFocus === "project" || prefs.resumeFocus === "mixed" ? prefs.resumeFocus : "skill";
    if (prefs.mode) mode.value = prefs.mode;
    // 分类/章节始终恢复到上次的值（岗位定制模式下只是不显示，切回来就能接着用）
    series.value = topics.value.some((item) => item.name === prefs.series) ? (prefs.series ?? "") : (topics.value[0]?.name ?? "");
    // 恢复上次选的章节；空串是合法的「全部」，所以恢复不到具体章节时就落回它
    chapterPath.value = chapters.value.some((item) => item.path === prefs.chapterPath) ? (prefs.chapterPath ?? "") : "";
    // 0（不限时）也是合法值，不能用真值判断
    if (prefs.settings) {
      full.value = prefs.settings.full ?? false;
      codingType.value = prefs.settings.codingType ?? "algorithm";
      codingDifficulty.value = prefs.settings.codingDifficulty ?? "easy";
      level.value = prefs.settings.level ?? "junior";
      project.value = prefs.settings.project ?? "mixed";
      adaptive.value = prefs.settings.adaptive ?? true;
      autoNext.value = prefs.settings.autoNext ?? false;
    }
    if (prefs.autoSpeak !== undefined) autoSpeak.value = prefs.autoSpeak;
    if (prefs.speakRate) speakRate.value = prefs.speakRate;
    // 语音识别引擎：存过就尊重用户选择，否则「配了转写服务就用它」（识别质量明显好于内置）
    if (prefs.voiceEngine === "browser" || prefs.voiceEngine === "model") voiceEngine.value = prefs.voiceEngine;
    else voiceEngine.value = asrAvailable.value ? "model" : "browser";
    if (voiceEngine.value === "model" && !asrAvailable.value) voiceEngine.value = "browser";
  } catch (error) { toast.error((error as Error).message); }
  finally { loading.value = false; }
}

/**
 * 语音输入：长按空格说话、松开结束。
 * 用浏览器内置的语音识别（Web Speech API）——零成本、零依赖、无需后端。
 * 注意它在 Chrome 下走 Google 服务器（国内不通），Edge 走 Microsoft 一般可用。
 */
const speechCtor = computed(() => ((window as any).webkitSpeechRecognition ?? (window as any).SpeechRecognition) as (new () => any) | undefined);
const listening = ref(false);
let recognition: any = null;
let holdTimer: number | undefined;
// 这次按住空格是否已被语音输入接管。接管后所有自动重复的 keydown 都必须拦掉默认行为，
// 否则浏览器会在输入框里连续插入空格——「长按一直出空格」就是这么来的。
let spaceHeld = false;
// 这一次按住是否真的开出了语音：用来区分「长按」和「轻点」
let voiceFired = false;
// 「希望一直在听」：长按期间为 true；主动停止或识别出错后置 false（决定 onend 后要不要自动续听）
let voiceActive = false;
// 内置识别边说边把文字写进 draft；取消这一轮时靠这份快照还原
let voiceDraftSnapshot = "";
// 这一轮语音已被取消（上滑取消、切题时中断）：迟到的转写结果不能再写进输入框
let captureCancelled = false;
// 不支持语音识别时只提示一次，避免每按一下空格都弹
let warnedNoSpeech = false;
// 长按多久算语音：低于这个时间当作轻点，交还给键盘输入
const VOICE_HOLD_MS = 300;
// 按住后上滑超过这个距离就变成「取消」，参考微信
const VOICE_CANCEL_DRAG = 60;

function startVoice() {
  const Ctor = speechCtor.value;
  if (!Ctor) return;
  // 正在朗读 AI 回复就先停掉：否则识别会把朗读的声音也当成你说的话录进去
  stopSpeak();
  // 自动续听会重复进入 startVoice，快照只在真正开始这一轮时记一次
  if (!voiceActive) voiceDraftSnapshot = draft.value;
  voiceActive = true;
  recognition = new Ctor();
  recognition.lang = "zh-CN";
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.onresult = (event: any) => {
    let finalText = "";
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const result = event.results[i];
      if (result.isFinal) finalText += result[0].transcript;
    }
    if (finalText) draft.value += finalText;
  };
  recognition.onerror = (event: any) => {
    // 真出错了就不再自动续听，否则会陷入「一直失败一直重开」的循环
    voiceActive = false;
    listening.value = false;
    // 内置识别依赖浏览器自带服务：国内网络、部分内核或安装成 PWA 后会被拦（network / service-not-allowed），
    // 这跟麦克风权限无关。配好转写服务就直接切过去，别让用户对着「没开权限」的提示白折腾。
    const builtinBlocked = event.error === "network" || event.error === "service-not-allowed" || event.error === "not-allowed";
    if (builtinBlocked && asrAvailable.value) {
      voiceEngine.value = "model";
      toast.warning("当前浏览器内置识别用不了，已改用硅基流动，松开后出字");
      return;
    }
    // 内置识别的报错只有错误码，常见的几种翻成人话——尤其权限被拒时，不翻译就像「没反应」
    const hint = event.error === "network"
      ? "内置语音识别服务连不上，可在配置里改用「硅基流动」"
      : ({ "not-allowed": "浏览器拦截了内置语音识别，可在配置里改用「硅基流动」",
           "service-not-allowed": "浏览器拦截了内置语音识别，可在配置里改用「硅基流动」",
           "audio-capture": "没有可用的麦克风",
           "no-speech": "没听到说话" } as Record<string, string>)[event.error];
    toast.error(hint ?? `语音识别失败：${event.error}`);
  };
  // 浏览器会在你停顿后自行结束会话（continuous 也不保证一直开着）。手还按着就自动续上，
  // 否则后半句直接没人听——那看起来就像「识别不准」。
  recognition.onend = () => {
    listening.value = false;
    if (voiceActive) window.setTimeout(() => { if (voiceActive) startVoice(); }, 150);
  };
  listening.value = true;
  try { recognition.start(); }
  catch {
    // start() 同步抛错（权限/状态异常）时不会触发 onerror，界面会停在「正在听」——必须在这里收尾
    voiceActive = false; listening.value = false;
    if (asrAvailable.value) {
      voiceEngine.value = "model";
      toast.warning("当前浏览器内置识别用不了，已改用硅基流动，请重新按住说话");
    } else {
      toast.error("内置语音识别启动失败，可在配置里改用「硅基流动」");
    }
  }
}

function stopVoice() {
  // 先放下「要继续听」的意愿，否则 stop() 触发的 onend 会立刻又把它拉起来
  voiceActive = false;
  if (!listening.value) return;
  try { recognition?.stop(); } catch { /* 已经停了 */ }
  listening.value = false;
}

/** 松开、失焦或卸载时收尾：清定时器、交还空格、停掉当前识别引擎。 */
function releaseSpace() {
  if (holdTimer) { window.clearTimeout(holdTimer); holdTimer = undefined; }
  spaceHeld = false;
  voiceFired = false;
  stopCapture();
}

/** 轻点空格：keydown 的默认输入被我们拦掉了，这里手动补一个空格回去。 */
function insertSpace(el: HTMLTextAreaElement) {
  const start = el.selectionStart ?? draft.value.length;
  const end = el.selectionEnd ?? start;
  draft.value = draft.value.slice(0, start) + " " + draft.value.slice(end);
  // 等 v-model 把新值写回输入框之后，再把光标放到刚插入的空格后面
  void nextTick(() => { el.selectionStart = el.selectionEnd = start + 1; });
}

/**
 * 输入框只挂一个 keydown：naive-ui 把 onKeydown 声明成 Function 属性，
 * 同一元素上写两个 @keydown 会被 Vue 合成数组，触发 prop 类型告警。
 * Enter 发送、Shift+Enter 换行，其余交给空格长按语音。
 *
 * isComposing / keyCode 229 必须挡住：中文输入法挑候选词也是按 Enter，
 * 不挡的话「选词」会直接把半句话发出去。
 */
function onKeydown(event: KeyboardEvent) {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    void send();
    return;
  }
  onSpaceDown(event);
}

/**
 * 长按空格说话、轻点打一个空格。
 * 「轻点还是长按」必须等松开才能定：按下时得先 preventDefault 拦掉默认的空格输入，
 * 否则长按会先落下一串空格；拦掉之后轻点就得自己把那个空格补回去。
 * 这样不管输入框里有没有字、光标在哪，长按都能起语音——旧版要求「空框或光标在开头」，
 * 而第一次语音输入后 v-model 回写会把光标停在文末，于是第二次长按被守卫挡掉、再也按不出语音。
 */
function onSpaceDown(event: KeyboardEvent) {
  if (paused.value || event.code !== "Space" || event.isComposing) return;
  // 长按产生的重复事件：已接管就必须在这里 preventDefault，不能先 return 再补
  if (event.repeat) {
    if (spaceHeld) event.preventDefault();
    return;
  }
  // 引擎不可用就别抢空格：抢了空格还得自己补回来，反而碍事
  if (!voiceReady.value) {
    if (!warnedNoSpeech) {
      warnedNoSpeech = true;
      toast.warning(voiceEngine.value === "model" ? "语音识别服务未配置，空格仍可正常输入" : "当前浏览器不支持内置语音识别，空格仍可正常输入");
    }
    return;
  }
  event.preventDefault();
  spaceHeld = true;
  voiceFired = false;
  holdTimer = window.setTimeout(() => { voiceFired = true; startCapture(); }, VOICE_HOLD_MS);
}
function onSpaceUp(event: KeyboardEvent) {
  if (event.code !== "Space" || !spaceHeld) return;
  const el = event.target as HTMLTextAreaElement;
  const wasTap = !voiceFired;
  releaseSpace();
  // 没到长按阈值就松开了 → 这是一次轻点，把空格补回输入框
  if (wasTap) insertSpace(el);
}

/**
 * 硅基流动转写这条路：长按录音、松开上传、出文字。
 * 和内置识别互斥，由配置面板的「语音识别」决定走哪条。
 * 代价是没有实时预览——音频得先上传再转写，松手后约一秒才出字。
 */
const recording = ref(false);
const transcribing = ref(false);
/** 仅在本次转写未成功时保留在浏览器内存，供原音频重试；不上传到历史。 */
const pendingVoiceAudio = ref<Blob | null>(null);
const voiceError = ref("");
let mediaRecorder: MediaRecorder | null = null;
let mediaStream: MediaStream | null = null;
let recordedChunks: Blob[] = [];

/** 这条引擎当前能不能用：内置看浏览器有没有那个构造器，模型看服务端配没配 key */
const voiceReady = computed(() => (voiceEngine.value === "model" ? asrAvailable.value : Boolean(speechCtor.value)));

/** 手机没有空格键：长按按钮说话、松开结束，和长按空格共用同一套流程 */
/**
 * 手机端微信式语音：长按输入框说话、松开结束；没按够时长就当轻点，聚焦输入框打字。
 * 桌面端这一层被 CSS 隐藏，仍走「长按空格 / 按住按钮」。
 */
const draftInput = ref<InstanceType<typeof NInput> | null>(null);
const holdingVoice = ref(false);
const holdCancelArmed = ref(false);
let holdVoiceTimer: number | undefined;
let holdStartY = 0;

function onHoldStart(event: PointerEvent) {
  // 转写中点击输入框应当直接进入输入，不要又开一轮录音
  if (transcribing.value) return;
  if (!voiceReady.value || !session.value || paused.value) return;
  holdStartY = event.clientY;
  holdCancelArmed.value = false;
  try { (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId); } catch { /* 不支持指针捕获时忽略 */ }
  holdVoiceTimer = window.setTimeout(() => {
    holdVoiceTimer = undefined;
    holdingVoice.value = true;
    // 收起键盘：否则录音时键盘还占着半屏
    (document.activeElement as HTMLElement | null)?.blur();
    startCapture();
  }, VOICE_HOLD_MS);
}

/** 按住后上滑：超过阈值进入取消态，滑回来又能恢复 */
function onHoldMove(event: PointerEvent) {
  if (!holdingVoice.value) return;
  holdCancelArmed.value = holdStartY - event.clientY > VOICE_CANCEL_DRAG;
}

function onHoldEnd() {
  // 转写中点击输入框不处理：等转写完成再输入，避免打断写回
  if (transcribing.value) return;
  if (holdVoiceTimer) { window.clearTimeout(holdVoiceTimer); holdVoiceTimer = undefined; }
  if (!holdingVoice.value) { draftInput.value?.focus(); return; }
  const cancelled = holdCancelArmed.value;
  holdingVoice.value = false;
  holdCancelArmed.value = false;
  if (cancelled) cancelCapture();
  else stopCapture();
}
const voiceEngineOptions = computed(() => [
  { label: "浏览器内置（实时出字）", value: "browser" },
  { label: asrAvailable.value ? "硅基流动（更准）" : "硅基流动（未配置）", value: "model", disabled: !asrAvailable.value },
]);
/** 选项名在窄面板里会被省略号截断，悬浮时用 title 显示全称（label 仍是字符串，搜索不受影响） */
function renderSelectLabel(option: { label?: string }) {
  return h("span", { title: option.label ?? "" }, option.label ?? "");
}

/** 解码后重采样成 16kHz 单声道 16bit WAV——这条格式已实测被硅基流动接受，且不依赖任何库。
 * 返回解码时长（秒）和峰值振幅：Opus 把短语音压得极小，字节数当不了「太短」判据；
 * 峰值则用来识别「录到了时长但全是静音」（虚拟麦克风）的情况。 */
async function toWav(blob: Blob): Promise<{ wav: Blob; seconds: number; peak: number }> {
  const audioContext = new AudioContext();
  let decoded: AudioBuffer;
  try { decoded = await audioContext.decodeAudioData(await blob.arrayBuffer()); }
  finally { void audioContext.close(); }
  const seconds = decoded.duration;

  const rate = 16000;
  const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil(decoded.duration * rate)), rate);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  const samples = (await offline.startRendering()).getChannelData(0);

  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const writeText = (offset: number, value: string) => { for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i)); };
  writeText(0, "RIFF"); view.setUint32(4, 36 + samples.length * 2, true); writeText(8, "WAVE");
  writeText(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  writeText(36, "data"); view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i += 1) {
    const value = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, value < 0 ? value * 0x8000 : value * 0x7fff, true);
  }
  return { wav: new Blob([view], { type: "audio/wav" }), seconds, peak: peakAmplitude(samples) };
}

/** 记住这次实际用的麦克风名，静音提示里能直接说清是哪个设备 */
const currentMicrophone = ref("");

/**
 * 打开麦克风：用系统默认输入设备。浏览器会在设备列表里标出它（「默认 - xxx」），
 * 若当前流没用上（比如浏览器站点设置里选了别的设备），就按系统默认重新开一次。
 * 不做设备类型猜测——系统里选的是哪个就用哪个。
 */
async function openMicrophone(): Promise<MediaStream | null> {
  const constraints: MediaTrackConstraints = { channelCount: 1, echoCancellation: true, noiseSuppression: true };
  // 先按默认开流：首次授权在这里完成，之后才能读到设备名
  let stream = await navigator.mediaDevices.getUserMedia({ audio: constraints });
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const systemDefault = findSystemDefaultInput(devices);
    if (systemDefault && systemDefault.deviceId !== stream.getAudioTracks()[0]?.getSettings?.().deviceId) {
      // 先开新流再关旧流：切换失败（比如蓝牙耳机刚好断开）还能退回默认流，不至于录不了音
      try {
        const retried = await navigator.mediaDevices.getUserMedia({ audio: { ...constraints, deviceId: { exact: systemDefault.deviceId } } });
        stream.getTracks().forEach((track) => track.stop());
        stream = retried;
      } catch { /* 切不过去就继续用当前流 */ }
    }
    const usedId = stream.getAudioTracks()[0]?.getSettings?.().deviceId;
    const used = devices.find((device) => device.deviceId === usedId);
    currentMicrophone.value = used ? stripDefaultPrefix(used.label) : "";
  } catch { /* 拿不到设备列表就沿用默认流 */ }
  return stream;
}

async function startRecording() {
  if (!navigator.mediaDevices?.getUserMedia) { toast.error("这个浏览器拿不到麦克风"); return; }
  try {
    mediaStream = await openMicrophone();
    if (!mediaStream) return;
    if (captureCancelled) { mediaStream.getTracks().forEach((track) => track.stop()); mediaStream = null; return; }
  } catch (error) {
    toast.error(`打不开麦克风：${(error as Error).message}`);
    return;
  }
  recordedChunks = [];
  mediaRecorder = new MediaRecorder(mediaStream);
  mediaRecorder.ondataavailable = (event) => { if (event.data.size) recordedChunks.push(event.data); };
  mediaRecorder.start();
  recording.value = true;
  // 复用同一个「正在听」提示位，模板不用分两套
  listening.value = true;
}

/** 停掉录音器并归还麦克风，返回录到的音频；取消时调用方直接丢掉返回值 */
async function closeRecorder(): Promise<Blob | null> {
  recording.value = false;
  listening.value = false;
  const recorder = mediaRecorder;
  const stream = mediaStream;
  mediaRecorder = null;
  mediaStream = null;
  if (!recorder) return null;
  // 等 onstop：这时最后的 chunk 才吐出来
  await new Promise<void>((resolve) => {
    recorder.onstop = () => resolve();
    try { recorder.stop(); } catch { resolve(); }
  });
  stream?.getTracks().forEach((track) => track.stop());
  const blob = new Blob(recordedChunks, { type: recorder.mimeType || "audio/webm" });
  recordedChunks = [];
  return blob;
}

async function stopRecording() {
  const blob = await closeRecorder();
  if (captureCancelled) return;
  if (!blob?.size) { toast.warning("没录到音频内容"); return; }
  await transcribeBlob(blob);
}

/** 取消本次录音：停掉采集、丢掉内容，不上传转写 */
function cancelRecording() {
  recordedChunks = [];
  void closeRecorder();
}

function discardPendingVoice() {
  pendingVoiceAudio.value = null;
  voiceError.value = "";
}

async function transcribeBlob(blob: Blob) {
  if (transcribing.value) return;
  pendingVoiceAudio.value = blob;
  voiceError.value = "";
  transcribing.value = true;
  try {
    const { wav, seconds, peak } = await toWav(blob);
    if (captureCancelled) return;
    // 「太短」按解码后的真实时长算：压缩字节数不可靠（说两个字也可能不到 2KB）。
    // 0.4s 以下才算误触，短语音正常送去转写，别替用户判断「说没说话」。
    if (seconds < 0.4) { toast.warning("录音太短，没录上内容"); discardPendingVoice(); return; }
    // 有足够时长但振幅接近 0：录到的是静音，再发上去也只会得到空文字，直接指出设备问题
    if (peak < SILENT_PEAK_THRESHOLD) {
      toast.warning(`没录到声音（当前麦克风：${currentMicrophone.value || "系统默认"}），请检查输入设备`);
      discardPendingVoice();
      return;
    }
    // duration 是服务端回传的音频时长（秒）：时长正常却 text 空 → 模型没认出来
    const data = await api<{ text: string; duration?: number }>(API.speechTranscribe, { method: "POST", headers: { "Content-Type": "audio/wav" }, body: wav });
    if (captureCancelled) return;
    if (data.text) { draft.value += data.text; discardPendingVoice(); }
    else voiceError.value = "没有识别出文字，可以重试或重新录音";
  } catch (error) {
    if (!captureCancelled) voiceError.value = (error as Error).message;
  }
  finally { transcribing.value = false; }
}

function retryTranscription() {
  if (pendingVoiceAudio.value && !transcribing.value) void transcribeBlob(pendingVoiceAudio.value);
}

/** 两条引擎共用的入口：长按开始 */
function startCapture() {
  if (transcribing.value) return;
  if (pendingVoiceAudio.value) { toast.warning("请先重试转写，或丢弃录音后重新说"); return; }
  stopSpeak();
  captureCancelled = false;
  if (voiceEngine.value === "model") void startRecording();
  else startVoice();
}
/**
 * 松开 / 失焦 / 卸载：停掉「实际在跑的那条」。
 * 注意判据用 mediaRecorder 而不是 voiceEngine.value——设置是可以边录边改的，
 * 按设置分支的话，录到一半把引擎切走就再也停不掉，麦克风会一直开着。
 */
function stopCapture() {
  voiceActive = false;
  if (mediaRecorder) { void stopRecording(); return; }
  stopVoice();
}

/** 取消本次语音：内置识别撤销已写入的文字，模型引擎丢弃录音 */
function cancelCapture() {
  captureCancelled = true;
  discardPendingVoice();
  if (mediaRecorder) { cancelRecording(); return; }
  if (!voiceActive && !listening.value) return;
  stopVoice();
  draft.value = voiceDraftSnapshot;
}

/**
 * AI 回复朗读：浏览器内置的语音合成（speechSynthesis）——免费、不走后端。
 * 自动朗读只覆盖「面试官提问」这一种消息；点评 / 标准答案 / 总评需要手动点喇叭，
 * 因为标准答案和总评动辄上千字，全自动会连着念很久。
 */
const {
  ttsSupported, autoSpeak, speakingId, speakingPaused, spokenThrough, speakRate, SPEAK_RATE_OPTIONS,
  isSpeaking, speak, stopSpeak, toggleSpeak,
} = useSpeechSynthesis(messages);
// 新消息到达时自动朗读、关掉开关时停止当前条：都在 useSpeechSynthesis 里（它自带 watch）。

/**
 * 题目消息上带的「本轮考点」（出题时随 payload 存下来）。
 * 老记录没有这个字段，返回空串、不渲染，不影响回看历史。
 */
const FRAMEWORK_HELP: Record<string, { name: string; hint: string }> = {
  conclusion: { name: "结论先行", hint: "先正面回答，再补关键依据或一个例子。" },
  process: { name: "按步骤讲", hint: "按实际顺序说做法，再点出关键控制与结果。" },
  tradeoff: { name: "问题-方案-取舍", hint: "先交代约束，再说做法和选择理由。" },
  story: { name: "讲经历（STAR）", hint: "说清背景、任务、自己的行动和结果。" },
};
function questionMeta(message: Message) {
  return message.kind === "question"
    ? message.payload as { focus?: { label?: string; index?: number; round?: number }; category?: string; phase?: string; followup?: boolean; framework?: string; frameworkSource?: string } | null
    : null;
}
function frameworkFor(message: Message) {
  const meta = questionMeta(message);
  return meta?.frameworkSource === "model" ? FRAMEWORK_HELP[meta.framework ?? ""] : undefined;
}
const expandedFramework = ref<number | null>(null);
function toggleFramework(index: number) {
  expandedFramework.value = expandedFramework.value === index ? null : index;
}
function isNewRound(message: Message) {
  const focus = questionMeta(message)?.focus;
  return !session.value?.settings?.full && (focus?.round ?? 1) > 1 && focus?.index === 1;
}
function focusText(message: Message) {
  const meta = questionMeta(message);
  if (!meta) return "";
  const phaseLabel = meta.phase === "basics" ? "基础热身" : meta.phase === "project" ? "项目经历"
    : meta.phase === "view" ? "开放讨论" : "";
  const stage = meta.followup ? "智能追问" : phaseLabel;
  return [stage, meta.category || meta.focus?.label].filter(Boolean).join(" · ");
}

/** 预览选中简历转换后的 Markdown——即模型实际会看到的内容。 */
const previewOpen = ref(false);
const previewText = ref("");
const previewLoading = ref(false);
async function openPreview() {
  if (!finished.value && session.value?.resumeExcerpt) {
    previewText.value = session.value.resumeExcerpt;
    previewOpen.value = true;
    return;
  }
  if (!displayResumePath.value) return toast.warning("请先选择简历");
  previewLoading.value = true;
  try {
    const data = await api<{ markdown: string; chars: number }>(API.resumesPreview, {
      method: "POST",
      body: JSON.stringify({ path: displayResumePath.value }),
    });
    previewText.value = data.markdown;
    previewOpen.value = true;
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "预览失败");
  } finally { previewLoading.value = false; }
}

/**
 * 预览自我介绍（私有的 markdown，按 md 渲染，和编辑页看到的一致）。
 * 目录下可能有多份（技术面 / HR 面），弹窗里也能切；选中的那份记在 localStorage，
 * 和自我介绍编辑页共用同一个键，两处看到的是同一份。
 */
const introOpen = ref(false);
const introText = ref("");
const introLoading = ref(false);
const introFiles = ref<{ file: string; name: string }[]>([]);
const introFile = ref("");
async function openIntro(file = "") {
  introLoading.value = true;
  try {
    const wanted = file || localStorage.getItem("self-intro-file") || "";
    const data = await api<{ files: { file: string; name: string }[]; file: string; markdown: string; exists: boolean }>(
      `${API.document("self-intro")}${wanted ? `?file=${encodeURIComponent(wanted)}` : ""}`,
    );
    introFiles.value = data.files;
    introFile.value = data.file;
    if (data.file) localStorage.setItem("self-intro-file", data.file);
    introText.value = data.exists ? data.markdown : "";
    introOpen.value = true;
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "打开自我介绍失败");
  } finally { introLoading.value = false; }
}

/** 开系统原生的目录选择框（浏览器拿不到真实路径，得由服务端弹） */
async function pickResumeDir() {
  try {
    const data = await api<{ path?: string; cancelled?: boolean }>(API.pickPath, {
      method: "POST",
      body: JSON.stringify({ kind: "folder", start: resumeDir.value }),
    });
    if (data.path) resumeDir.value = data.path;
  } catch (error) { toast.error((error as Error).message); }
}

/** 把页面上的简历目录写回 interview/.env，并重新扫描该目录。 */
async function saveResumeDir() {
  const dir = resumeDir.value.trim();
  if (!dir) return toast.warning("请先填写简历目录");
  savingDir.value = true;
  try {
    const data = await api<{ resumeDir: string; resumes: typeof resumes.value; jobs: typeof jobs.value }>(API.resumeDir, {
      method: "POST",
      body: JSON.stringify({ dir }),
    });
    resumeDir.value = data.resumeDir;
    resumes.value = data.resumes;
    jobs.value = data.jobs ?? [];
    if (!jobs.value.some((job) => job.path === jdPath.value)) jdPath.value = "";
    syncResumeSelection();
    toast.success(`已保存，该目录下找到 ${data.resumes.length} 份简历`);
  } catch (error) { toast.error((error as Error).message); }
  finally { savingDir.value = false; }
}

async function restore() {
  const id = localStorage.getItem("interview-session");
  if (!id) return;
  try {
    // 路由切走时旧页面发出的暂停请求可能还没落地，先等它收尾再读状态
    await waitForAutoPause();
    const data = await api<{ session: Session; messages: Message[] }>(API.interview(id));
    session.value = data.session; messages.value = data.messages;
    // 上次切后台或离开页面时自动暂停的：回到页面直接续上，不让用户再点「继续」
    if (data.session.status === "paused" && isAutoPaused(data.session.id)) {
      const resumed = await api<{ session: Session; messages: Message[] }>(API.interviewResume(data.session.id), { method: "POST" }).catch(() => null);
      if (resumed) {
        session.value = resumed.session;
        messages.value = resumed.messages;
        clearAutoPaused(data.session.id);
      }
    } else {
      clearAutoPaused(data.session.id);
    }
    // 恢复的历史消息不算「新消息」，把水位抬到最新一条，避免一刷新就自动念旧题
    spokenThrough.value = messages.value.at(-1)?.id ?? 0;
    if (finished.value) {
      localStorage.removeItem("interview-session");
      await scrollBottom("auto");
      return;
    }
    // 面板跟着进行中的会话走，否则显示的是上次的选择、和当前面试对不上
    full.value = data.session.settings?.full ?? false;
    mode.value = data.session.mode;
    jdPath.value = jobs.value.some((job) => job.path === data.session.jdPath) ? data.session.jdPath ?? "" : "";
    resumeFocus.value = data.session.resumeFocus ?? "skill";
    if (showKnowledgeScope.value) {
      series.value = data.session.series;
      chapterPath.value = data.session.chapterPath;
    }
    if (data.session.settings) {
      const restored = data.session.settings;
      level.value = restored.level;
      project.value = restored.project;
      adaptive.value = restored.adaptive;
      autoNext.value = restored.autoNext;
      codingType.value = restored.codingType ?? "algorithm";
      codingDifficulty.value = restored.codingDifficulty ?? "easy";
    }
    const group = resumeGroups.value.find((name) => resumes.value.some((item) => item.dir === name && item.path === data.session.resumePath));
    if (group) { resumeGroup.value = group; syncResumeSelection(data.session.resumePath); }
    // 刷新/重新进入会话时直接落到最后一条消息
    await scrollBottom("auto");
  } catch (error) {
    // 只有服务端明确说这场记录不存在时才丢掉本地指针；网络失败、服务重启期间保留，刷新后还能接着恢复
    if ((error as { status?: number }).status === 404) {
      localStorage.removeItem("interview-session");
      clearAutoPaused(id);
      return;
    }
    toast.error((error as Error).message);
  }
}


/**
 * 请求失败后以服务端记录为准刷新一次。
 * 流式请求失败不代表服务端没处理：用户消息通常已经落库，AI 回复也可能已经写完，
 * 不拉回来就会出现「聊天里没有，重新发送却被当成上下文」的错位。
 */
async function syncMessages(): Promise<boolean> {
  if (!session.value) return false;
  try {
    const data = await api<{ session: Session; messages: Message[] }>(API.interview(session.value.id));
    session.value = data.session;
    messages.value = data.messages;
    if (!["active", "paused"].includes(data.session.status)) localStorage.removeItem("interview-session");
    await scrollBottom();
    return true;
  } catch { return false; }
}

async function start() {
  if (sending.value || locked.value) return;
  if (!resumePath.value) return toast.warning("请先选择简历");
  // 岗位定制与人事面试都不用手选章节，这两项空着也能开
  // 章节可以留空（= 全部），这时不需要拦
  if (showKnowledgeScope.value && !series.value) return toast.warning("请先选好知识分类");
  starting.value = true;
  sending.value = true;
  try {
    const data = await api<{ session: Session; messages: Message[] }>(API.interviews, { method: "POST", body: JSON.stringify({ resumePath: resumePath.value, series: showKnowledgeScope.value ? series.value : "", chapterPath: showKnowledgeScope.value ? chapterPath.value : "", mode: selectedMode.value, settings: settings.value, jdPath: full.value || jdMode.value ? selectedJob.value : "", resumeFocus: showResumeFocus.value ? resumeFocus.value : undefined }) });
    cancelCapture();
    stopSpeak();
    draft.value = "";
    session.value = data.session; messages.value = data.messages;
    localStorage.setItem("interview-session", data.session.id);
    // 新开一场：水位归零，第一条提问才会自动朗读
    spokenThrough.value = 0;
    await scrollBottom();
  } catch (error) { toast.error((error as Error).message); }
  finally { starting.value = false; sending.value = false; }
}

/** 服务端已经写下这条消息之后的新内容，说明这一轮落库完成 */
function hasNewMessages(messages: Message[], lastMessageId: number, sentContent: string, questionMessageId?: number) {
  if (!sentContent) return messages.some((item) => (item.id ?? 0) > lastMessageId);
  let currentQuestionId: number | undefined;
  for (const item of messages) {
    if (item.kind === "question") currentQuestionId = item.id;
    if ((questionMessageId === undefined || questionMessageId === currentQuestionId)
      && (item.id ?? 0) > lastMessageId && item.role === "user" && item.content === sentContent) return true;
  }
  return false;
}

/**
 * 手机切后台、锁屏会掐断连接，但服务端不会跟着停：这一轮仍会跑完并落库。
 * 这里等它写完再把服务端记录拉回来，用户不用重发，也不会看到「网络中断」。
 */
async function waitForServerTurn(lastMessageId: number, sentContent: string, questionMessageId?: number): Promise<boolean> {
  aiStage.value = "连接中断，正在等服务端把这一轮处理完…";
  // 3 秒一次；页面在后台时定时器会被节流，回到前台会自然继续查
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (stopRequested.value) return false;
    const id = session.value?.id;
    if (!id) return false;
    const data = await api<{ session: Session; messages: Message[] }>(API.interview(id)).catch(() => null);
    if (data && hasNewMessages(data.messages, lastMessageId, sentContent, questionMessageId)) {
      session.value = data.session;
      messages.value = data.messages;
      if (!["active", "paused"].includes(data.session.status)) localStorage.removeItem("interview-session");
      await scrollBottom();
      return true;
    }
    await new Promise((resolve) => window.setTimeout(resolve, 3_000));
  }
  return false;
}

/** 停止生成：先让服务端中断这一轮，再断本地的流；顺序反了服务端会把结果写完 */
async function stopGenerating() {
  const id = session.value?.id;
  const request = activeRequest.value;
  if (!id || !request) return;
  stopRequested.value = true;
  try {
    await api(API.interviewCancel(id), { method: "POST", body: JSON.stringify({ turnId: request.turnId }) });
  } catch { /* 没在跑或已结束，本地照样断 */ }
  request.controller.abort();
}

/** 返回是否成功，调用方（如结束确认弹窗）据此决定要不要关窗。 */
async function submit(body: Record<string, unknown>, restoreDraft?: () => void) {
  if (!session.value || sending.value) return false;
  sending.value = true;
  if (session.value.status === "paused" && body.action !== "end") resumeActionAt.value = Date.now();
  stopRequested.value = false;
  let streamedText = "";
  // 失败恢复时要判断「服务端有没有写下这一轮」，所以发之前先记住当前最后一条消息
  const lastMessageId = messages.value.reduce((max, item) => Math.max(max, item.id ?? 0), 0);
  const questionMessageId = typeof body.questionMessageId === "number" ? body.questionMessageId
    : [...messages.value].reverse().find((item) => item.kind === "question")?.id;
  // 切后台时系统会掐断连接：记一下，失败后按「服务端还在跑」处理
  let hiddenDuringRequest = false;
  const watchVisibility = () => { if (document.visibilityState === "hidden") hiddenDuringRequest = true; };
  document.addEventListener("visibilitychange", watchVisibility);
  // 自己发的消息先上屏：等模型整轮跑完才出现，看起来就像「没发出去」。
  // 成功后整体换成服务端返回的 messages，失败时随 pending 一起回滚。
  const localMessage: Message | null = typeof body.content === "string" && body.content.trim()
    ? { role: "user", kind: "text", content: String(body.content), pending: true }
    : null;
  if (localMessage) { messages.value = [...messages.value, localMessage]; void scrollBottom(); }
  try {
    aiStage.value = "AI 正在理解你的消息…";
    const request = body.action ? null : {
      turnId: crypto.getRandomValues(new Uint32Array(4)).join("-"),
      controller: new AbortController(),
    };
    activeRequest.value = request;
    const data = await apiStream<{ session: Session; messages: Message[] }>(API.interviewMessages(session.value.id), {
      method: "POST", body: JSON.stringify({ ...body, questionMessageId, turnId: request?.turnId, stream: true }),
      signal: request?.controller.signal,
    }, (event) => {
      if (event.type === EVENT.stage) {
        aiStage.value = "AI 正在处理…";
      }
      if (event.type === EVENT.tool) {
        // 工具名来自 pi：read / bash 是查资料，edit / write 是整理想法
        aiStage.value = event.name === "read" || event.name === "bash" ? "AI 正在查阅资料…" : "AI 正在整理结果…";
      }
      if (event.type === EVENT.draft && event.content) {
        // 收到的是**增量片段**，必须拼接。早期服务端推的是累积整段、前端用赋值接，
        // 逐字之后若还赋值，气泡里就只剩最后一个字。
        streamedText += event.content;
        // 只清掉上一条 AI 流式气泡，自己刚发的那条（localMessage）要留着
        messages.value = [...messages.value.filter((item) => !item.pending || item.role === "user"), {
          role: "assistant", kind: event.kind || "followup", content: streamedText, pending: true,
        }];
        void scrollBottom();
      }
      if (event.type === EVENT.evaluation && event.evaluation) {
        messages.value = [...messages.value.filter((item) => !item.pending || item.role === "user"), {
          role: "assistant", kind: "evaluation", content: event.evaluation.comment,
          evaluation: event.evaluation, pending: true,
        }];
        void scrollBottom();
      }
    });
    session.value = data.session; messages.value = data.messages;
    // 暂停中的会话刷新后要能接着暂停，所以只有真正结束才清掉
    if (!["active", "paused"].includes(data.session.status)) localStorage.removeItem("interview-session");
    await scrollBottom();
    return true;
  } catch (error) {
    const sentContent = typeof body.content === "string" ? body.content.trim() : "";
    // 失败时只收掉 AI 的临时流式气泡，自己发的那条留着：
    // 服务端很可能已经存下这条回答，直接删掉就会出现「聊天里没有、AI 上下文里却有」的错位
    messages.value = messages.value
      .filter((item) => !(item.pending && item.role === "assistant"))
      .map((item) => (item.pending ? { ...item, pending: false } : item));
    // 切后台导致的断连不算失败：服务端还在跑，等它写完直接显示
    if (hiddenDuringRequest && !activeRequest.value?.controller.signal.aborted && await waitForServerTurn(lastMessageId, sentContent, questionMessageId)) return true;
    toast.error((error as Error).name === "AbortError" ? "已取消本次 AI 处理" : (error as Error).message);
    // 用服务端的真实记录覆盖，界面才会和 AI 的上下文一致
    const synced = await syncMessages();
    const saved = synced && hasNewMessages(messages.value, lastMessageId, sentContent, questionMessageId);
    // 服务端没存下这条回答（或压根没连上）才把草稿还回去让用户重发，避免重复提交
    if (!saved) restoreDraft?.();
    return false;
  }
  finally {
    document.removeEventListener("visibilitychange", watchVisibility);
    resumeActionAt.value = null;
    sending.value = false;
    aiStage.value = "";
    activeRequest.value = null;
  }
}

async function send(value = draft.value) {
  if (sending.value || pausing.value) return;
  const content = value.trim();
  if (!content) return;
  const command = active.value || paused.value ? interviewCommand(content) : null;
  if (command === "next") return act("next");
  if (command === "end") { endConfirmOpen.value = true; return; }
  const previous = draft.value;
  draft.value = "";
  pendingAction.value = "send";
  try {
    const before = session.value?.completedCount ?? 0;
    const submitted = await submit({ content }, () => {
      // 等待期间可能已经输入下一条消息，取消或失败时不能覆盖它。
      if (!draft.value) draft.value = previous;
    });
    const current = session.value;
    if (!submitted || !active.value || !current || (current.completedCount ?? 0) <= before) return;
    const fullMock = current.settings?.full === true;
    if (fullMock || (current.settings?.autoNext && current.mode !== "written" && !draft.value.trim())) {
      await act("next", fullMock);
    }
  } finally {
    pendingAction.value = "";
  }
}

/** 「下一题」「结束」「查看答案」是明确动作，直接告诉服务端，不经过模型判断。 */
async function act(action: "next" | "end" | "reveal", keepDraft = false) {
  if (action === "next") {
    const questionMessageId = [...messages.value].reverse().find((item) => item.kind === "question")?.id;
    if (session.value?.currentQuestionState === "unanswered") {
      skipQuestionMessageId = questionMessageId;
      skipConfirmOpen.value = true;
      return;
    }
    return executeAction(action, { questionMessageId }, keepDraft);
  }
  return executeAction(action);
}

/** 确认跳过后真正执行切题：带 skip 标记，服务端才会放行未消费题的切题请求 */
async function confirmSkip() {
  skipConfirmOpen.value = false;
  return executeAction("next", { skip: true, questionMessageId: skipQuestionMessageId });
}

async function executeAction(action: "next" | "end" | "reveal", extra: Record<string, unknown> = {}, keepDraft = false) {
  // 切题时先收掉还在跑的语音：否则迟到的识别/转写结果会写进下一题的输入框，
  // 看起来像一串杂音，还会把输入框撑高
  if (holdingVoice.value || mediaRecorder || voiceActive || transcribing.value || pendingVoiceAudio.value) cancelCapture();
  holdingVoice.value = false;
  holdCancelArmed.value = false;
  const previousDraft = draft.value;
  pendingAction.value = action;
  try {
    const done = await submit({ action, ...extra });
    if (done && action === "next" && !keepDraft && draft.value === previousDraft) draft.value = "";
    return done;
  } finally {
    pendingAction.value = "";
  }
}

/** 暂停 / 继续：服务端只改状态与暂停计时，不调用模型。 */
const pausing = ref(false);
async function togglePause() {
  if (!session.value || sending.value || pausing.value || finished.value) return;
  const wasPausing = paused.value;
  pausing.value = true;
  try {
    const endpoint = wasPausing ? API.interviewResume(session.value.id) : API.interviewPause(session.value.id);
    const data = await api<{ session: Session; messages: Message[] }>(endpoint, { method: "POST" });
    session.value = data.session;
    messages.value = data.messages;
    if (wasPausing) clearAutoPaused(data.session.id);
    toast.success(wasPausing ? "继续面试" : "已暂停，计时停住了");
  } catch (error) { toast.error((error as Error).message); }
  finally { pausing.value = false; }
}

/**
 * 切到后台或离开页面时自动暂停计时，回来自动继续。
 * 只恢复「自动暂停」的那一次，用户手动点暂停的不会被自动继续。
 */
function pauseOnLeave() {
  if (!session.value || paused.value || finished.value || pausing.value || sending.value) return;
  const id = session.value.id;
  // 先落标记再发请求：切路由时组件先卸载、请求后落地，回到页面要等它并续上
  markAutoPaused(id);
  trackAutoPause((async () => {
    pausing.value = true;
    try {
      const data = await api<{ session: Session; messages: Message[] }>(API.interviewPause(id), { method: "POST" });
      session.value = data.session;
      messages.value = data.messages;
    } catch {
      // 请求失败说明这次没停住（正在处理消息时服务端也会拒绝暂停）；别让标记把下次进页面带偏
      clearAutoPaused(id);
    } finally {
      pausing.value = false;
    }
  })());
}

/** 回到前台：先等暂停请求落地，再续上，避免竞态留下「已暂停」 */
async function resumeOnReturn() {
  await waitForAutoPause();
  const current = session.value;
  if (!current || !isAutoPaused(current.id)) return;
  if (!paused.value) { clearAutoPaused(current.id); return; }
  pausing.value = true;
  try {
    const data = await api<{ session: Session; messages: Message[] }>(API.interviewResume(current.id), { method: "POST" });
    session.value = data.session;
    messages.value = data.messages;
    clearAutoPaused(current.id);
  } catch (error) { toast.error((error as Error).message); }
  finally { pausing.value = false; }
}

function onVisibilityChange() {
  if (document.visibilityState === "hidden") pauseOnLeave();
  else void resumeOnReturn().then(updatePresence);
}

async function updatePresence() {
  const id = session.value?.id;
  if (!id || !active.value || pausing.value || presenceInFlight || disposed || document.visibilityState === "hidden") return;
  presenceInFlight = true;
  try {
    const data = await api<Pick<Session, "status" | "lastActiveAt">>(API.interviewPresence(id), { method: "POST" });
    const current = session.value;
    if (disposed || current?.id !== id || current.status !== "active" || pausing.value) return;
    if (data.status === "active") {
      if (data.lastActiveAt && (!current.lastActiveAt || data.lastActiveAt > current.lastActiveAt)) {
        current.lastActiveAt = data.lastActiveAt;
      }
    } else if (!sending.value) {
      await syncMessages();
    }
  } catch { /* 离线时停止续时，连接恢复后再同步 */ }
  finally { presenceInFlight = false; }
}

/** 关页面或刷新时等不到响应，用 keepalive 把暂停请求发出去；回来时按标记直接续上 */
function pauseOnUnload() {
  if (!session.value || paused.value || finished.value || sending.value) return;
  markAutoPaused(session.value.id);
  void fetch(API.interviewPause(session.value.id), { method: "POST", keepalive: true });
}

/** 结束面试前先问一句：这场要不要留下记录。 */
const endConfirmOpen = ref(false);
const skipConfirmOpen = ref(false);
let skipQuestionMessageId: number | undefined;
const discarding = ref(false);

/** 保存并结束：走正常结束流程，服务端会生成总评并写入面试历史。 */
async function endAndSave() {
  if (await act("end")) {
    if (interviewCommand(draft.value) === "end") draft.value = "";
    endConfirmOpen.value = false;
  }
}

/** 不保存结束：直接丢弃本场会话记录，不生成总评； */
async function endAndDiscard() {
  if (!session.value || discarding.value) return;
  discarding.value = true;
  try {
    await api(API.interviewDiscard(session.value.id), { method: "POST" });
    endConfirmOpen.value = false;
    newInterview();
    toast.success("已结束，本场面试未写入历史");
  } catch (error) { toast.error((error as Error).message); }
  finally { discarding.value = false; }
}

async function scrollBottom(behavior: ScrollBehavior = "smooth") { await nextTick(); chat.value?.scrollTo({ top: chat.value.scrollHeight, behavior }); }
/** 优化成功后只替换这一条气泡的内容，不整页刷新 */
function replaceMessageContent(messageId: number | undefined, content: string) {
  if (!messageId) return;
  messages.value = messages.value.map((item) => (item.id === messageId ? { ...item, content } : item));
}
function newInterview() { cancelCapture(); session.value = null; messages.value = []; localStorage.removeItem("interview-session"); }

// 切换模式时**不动** series/chapterPath/jdPath 的真实值，只让选择框显示成空
//（见下面模板的 :value），这样来回切换能保留各自上次的选择。
function pickSeries(value: string) {
  series.value = value;
  // 换分类后默认回到「全部」：新分类下从零挑一章没有依据，全交给模型更省事
  chapterPath.value = "";
}
// 哨兵值落到内部状态时还原成空串——后端把空章节当作「开放章节」
function pickChapter(value: string) { chapterPath.value = value === ALL_CHAPTERS ? "" : value; }

// 任何一项改动都自动记住，下次打开直接恢复
watch([resumeGroup, resumePath, series, chapterPath, mode, settings, jdPath, resumeFocus, autoSpeak, speakRate, voiceEngine], savePrefs);
watch(voiceEngine, () => { if (pendingVoiceAudio.value) cancelCapture(); });

onMounted(async () => {
  // 必须先拿到简历/章节列表，restore() 才能把面板对齐到会话的真实选择
  await loadBootstrap();
  await restore();
  if (disposed) return;
  timer = window.setInterval(() => {
    now.value = Date.now();
  }, 1000);
  presenceTimer = window.setInterval(updatePresence, PRESENCE_INTERVAL_MS);
  void updatePresence();
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pagehide", pauseOnUnload);
});
onBeforeUnmount(() => {
  disposed = true;
  window.clearInterval(presenceTimer);
  document.removeEventListener("visibilitychange", onVisibilityChange);
  window.removeEventListener("pagehide", pauseOnUnload);
  pauseOnLeave();
  window.clearInterval(timer); activeRequest.value?.controller.abort(); cancelCapture(); releaseSpace(); stopSpeak(); if (holdVoiceTimer) window.clearTimeout(holdVoiceTimer);
});
</script>

<template>
  <div class="workspace">
    <aside class="config-panel">
      <div class="eyebrow">INTERVIEW SETUP</div>
      <h1>{{ finished ? "配置下一场面试" : "配置本次面试" }}</h1>
      <n-spin :show="loading">
        <div class="form-stack">
          <n-radio-group :value="full ? 'full' : 'practice'" :disabled="locked" class="interview-kind"
            aria-label="进行方式" @update:value="(value: string) => { full = value === 'full'; }">
            <n-radio-button value="practice">专项练习</n-radio-button>
            <n-radio-button value="full">完整模拟</n-radio-button>
          </n-radio-group>
          <template v-if="displayResumeGroups.length > 1">
            <label>人员</label>
            <n-select :value="displayResumeGroup" :disabled="locked" :render-label="renderSelectLabel"
              :options="displayResumeGroups" @update:value="(group: string) => { resumeGroup = group; syncResumeSelection(); }" />
          </template>
          <label>简历</label>
          <div class="inline">
            <n-select :value="displayResumePath" @update:value="(value: string) => { resumePath = value; }" :disabled="locked" filterable :render-label="renderSelectLabel" :consistent-menu-width="false" :options="displayResumeOptions" />
            <n-button :disabled="!displayResumePath && (finished || !session?.resumeExcerpt)" :loading="previewLoading" @click="openPreview">预览</n-button>
          </div>
          <div class="two-cols interview-fields">
            <div>
              <label>面试形式</label>
              <n-select :value="selectedMode" :disabled="locked" :options="full ? MODE_OPTIONS : practiceModeOptions" @update:value="(value: string) => { mode = value; }" />
            </div>
            <div><label>岗位等级</label><n-select v-model:value="level" :disabled="locked" :options="LEVEL_OPTIONS" /></div>
          </div>
          <template v-if="full || jdMode">
            <label>目标岗位（可选）</label>
            <n-select :value="selectedJob || null" :disabled="locked" clearable filterable :placeholder="full ? '按简历综合出题' : '不选则按简历出题'"
              :render-label="renderSelectLabel" :consistent-menu-width="false" :options="displayJobOptions" @update:value="(value: string | null) => { jdPath = value ?? ''; }" />
          </template>
          <div v-if="selectedMode === 'coding' && !full" class="two-cols interview-fields">
            <div><label>练习内容</label><n-select v-model:value="codingType" :disabled="locked" :options="[{label:'算法 · Hot 100',value:'algorithm'},{label:'SQL',value:'sql'}]" /></div>
            <div><label>题目难度</label><n-select v-model:value="codingDifficulty" :disabled="locked" :options="[{label:'简单',value:'easy'},{label:'中等',value:'medium'},{label:'困难',value:'hard'}]" /></div>
          </div>
          <template v-if="showResumeFocus">
            <label>练习内容</label>
            <n-select v-model:value="resumeFocus" :disabled="locked" :options="RESUME_FOCUS_OPTIONS" />
          </template>
          <div v-if="showKnowledgeScope" class="two-cols interview-fields">
            <div>
              <label>知识分类</label>
              <n-select :value="series" :disabled="locked" :render-label="renderSelectLabel" :options="topics.map(s => ({ label: s.name, value: s.name }))" @update:value="pickSeries" />
            </div>
            <div>
              <label>章节</label>
              <n-select :value="chapterPath || ALL_CHAPTERS" :disabled="locked" filterable :render-label="renderSelectLabel" :options="chapterOptions" @update:value="pickChapter" />
            </div>
          </div>
          <n-button v-if="!session || finished" type="primary" size="large" :loading="starting" :disabled="sending" block @click="start">
            {{ finished ? "开始新面试" : "开始面试" }}
          </n-button>
          <details class="interview-more">
            <summary>更多设置</summary>
            <div class="form-stack">
              <template v-if="showProjectFocus">
                <label>项目题侧重</label>
                <n-select v-model:value="project" :disabled="locked" :options="PROJECT_OPTIONS" />
              </template>
              <div v-if="selectedMode !== 'written'" class="switch-row"><label>智能连续追问</label><n-switch v-model:value="adaptive" :disabled="locked" /></div>
              <div v-if="!full && selectedMode !== 'written'" class="switch-row"><label>自动进入下一题</label><n-switch v-model:value="autoNext" :disabled="locked" /></div>
              <div class="switch-row">
                <label>语音识别</label>
                <n-select v-model:value="voiceEngine" size="small" style="width: 180px" :render-label="renderSelectLabel" :options="voiceEngineOptions" />
              </div>
              <div class="switch-row">
                <label>AI 回复自动朗读</label>
                <div class="switch-row-right">
                  <n-select v-model:value="speakRate" size="small" style="width: 84px" :render-label="renderSelectLabel" :options="SPEAK_RATE_OPTIONS" />
                  <n-switch v-model:value="autoSpeak" />
                </div>
              </div>
              <label>简历根目录</label>
              <div class="inline inline-3">
                <n-input v-model:value="resumeDir" :disabled="locked" placeholder="简历所在目录的绝对路径" />
                <n-button v-if="pathPickerEnabled" :disabled="locked" @click="pickResumeDir">浏览</n-button>
                <n-button :disabled="locked" :loading="savingDir" @click="saveResumeDir">应用</n-button>
              </div>
            </div>
          </details>
        </div>
      </n-spin>
    </aside>

    <section class="chat-panel">
      <div class="chat-head">
        <div><div class="eyebrow">LIVE SESSION</div><h2>{{ sessionTitle }}</h2><small v-if="session && !session.settings?.full">专项练习 · 第 {{ sessionRound }} 轮</small></div>
        <div class="session-meta">
          <n-button v-if="finished && session?.settings?.full && session.completedCount" size="small" type="primary" @click="router.push('/history/' + session.id)">逐题回顾</n-button>
          <n-button size="tiny" quaternary :loading="introLoading" @click="openIntro()">自我介绍</n-button>
          <n-tag v-if="session" :type="statusType">{{ statusText }}</n-tag><span v-if="session" title="已用时间" class="timer" :class="{ paused: timerPaused }">{{ timerText }}</span>
        </div>
      </div>
      <div class="messages-shell">
        <div ref="chat" class="messages">
        <div v-if="!messages.length" class="welcome">
          <div class="welcome-orb">问</div><h2>准备好，把理解说出来</h2>
          <p v-if="full">作答后自动进入下一题，面试结束后可逐题查看点评和标准答案。</p>
          <p v-else>答完可查看点评和标准答案，再点「下一题」继续。</p>
        </div>
        <article v-for="(message, index) in messages" :key="message.id ?? -index - 1" class="message" :class="[message.role, message.kind]">
          <div class="avatar">{{ message.role === 'user' ? '我' : 'AI' }}</div>
          <div class="bubble">
            <span v-if="message.kind === 'evaluation'" class="message-label">本题点评</span>
            <span v-else-if="message.kind === 'answer'" class="message-label">标准答案</span>
            <span v-else-if="message.kind === 'notice'" class="message-label">提示</span>
            <!-- 题目上的本轮考点（老记录没有 payload，focusText 返回空串就不渲染） -->
            <div v-if="message.kind === 'question'" class="question-labels">
              <span v-if="isNewRound(message)" class="message-label">进入第 {{ questionMeta(message)?.focus?.round }} 轮</span>
              <span v-if="focusText(message)" class="message-label focus-label">{{ focusText(message) }}</span>
              <button v-if="frameworkFor(message)" type="button" class="question-framework-toggle"
                :aria-expanded="expandedFramework === (message.id ?? -index - 1)"
                :aria-controls="'framework-' + (message.id ?? -index - 1)"
                @click="toggleFramework(message.id ?? -index - 1)">
                答题框架<span class="framework-chevron" aria-hidden="true" />
              </button>
              <p v-if="frameworkFor(message)" v-show="expandedFramework === (message.id ?? -index - 1)"
                :id="'framework-' + (message.id ?? -index - 1)" class="question-framework-hint">
                <strong>{{ frameworkFor(message)?.name }}</strong> · {{ frameworkFor(message)?.hint }}
              </p>
            </div>
            <span v-else-if="message.kind === 'summary'" class="message-label">本场总评</span>
            <!-- eslint-disable-next-line vue/no-v-html -- markdown-it 以 html:false 渲染，已转义原始 HTML -->
            <!-- 模型输出按 markdown 渲染；用户自己打的内容保持原文，免得被当成语法 -->
            <!-- eslint-disable-next-line vue/no-v-html -- markdown-it 以 html:false 渲染，已转义原始 HTML -->
            <div v-if="message.role === 'assistant'" class="message-text" v-html="renderMarkdown(message.content)" />
            <div v-else class="message-text">{{ message.content }}</div>
            <!-- AI 消息下方的朗读按钮：喇叭 / 暂停 / 继续 三个图标同规格（同一套填充 SVG，不用 emoji） -->
            <button v-if="message.role === 'assistant' && ttsSupported" class="speak-btn"
              :class="{ active: isSpeaking(message) }"
              :title="isSpeaking(message) ? (speakingPaused ? '继续朗读' : '暂停朗读') : '朗读这条回复'"
              :aria-label="isSpeaking(message) ? (speakingPaused ? '继续朗读' : '暂停朗读') : '朗读这条回复'"
              @click="toggleSpeak(message)">
              <svg v-if="!isSpeaking(message)" class="speak-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>
              <svg v-else-if="!speakingPaused" class="speak-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>
              <svg v-else class="speak-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>
            </button>
            <!-- 标准答案、点评与追问回应可预览后优化 -->
            <OptimizeText
              v-if="message.id && !message.pending && (message.kind === 'answer' || message.kind === 'evaluation' || (message.role === 'assistant' && message.kind === 'followup'))"
              :session-id="session?.id ?? ''"
              :message-id="message.id"
              :kind="message.kind === 'answer' ? 'answer' : message.kind === 'evaluation' ? 'evaluation' : 'followup'"
              @optimized="(content) => replaceMessageContent(message.id, content)"
            />
          </div>
        </article>
        </div>
        <ChatJumps :target="chat" />
      </div>
      <div class="composer" :class="{ disabled: !session }">
        <div class="composer-input">
          <n-input ref="draftInput" v-model:value="draft" type="textarea" :autosize="{ minRows: 1, maxRows: 6 }" :disabled="!session" :placeholder="finished ? '面试已结束，可以继续追问（长按可语音输入）' : paused ? '输入回答或追问，发送后继续计时' : '输入你的回答，或直接追问（长按可语音输入）'"
            @keydown="onKeydown" @keyup="onSpaceUp" @blur="releaseSpace" />
          <!-- 手机端长按说话、轻点回到键盘；桌面端被 CSS 隐藏 -->
          <div v-if="!paused" class="voice-hold-layer" :class="{ active: holdingVoice, transcribing, cancel: holdCancelArmed }"
            @pointerdown.prevent="onHoldStart" @pointermove="onHoldMove" @pointerup.prevent="onHoldEnd" @pointercancel="onHoldEnd" @contextmenu.prevent>
            <span v-if="holdingVoice">{{ holdCancelArmed ? "松开 取消" : "松开 结束" }}</span>
            <span v-else-if="transcribing">转写中…</span>
          </div>
        </div>
        <div v-if="pendingVoiceAudio && voiceEngine === 'model'" class="voice-retry" role="status" aria-live="polite">
          <span class="voice-retry-text">{{ transcribing ? '正在转成文字…' : voiceError || '录音已就绪' }}</span>
          <div class="voice-retry-actions">
            <n-button size="small" type="primary" :disabled="transcribing" :loading="transcribing" @click="retryTranscription">{{ transcribing ? '转写中' : '重试转文字' }}</n-button>
            <n-button size="small" :disabled="transcribing" @click="discardPendingVoice">丢弃录音</n-button>
          </div>
        </div>
        <div class="composer-foot">
          <span class="foot-tip-desktop">Enter 发送 · Shift + Enter 换行 · 长按空格语音输入</span>
          <div class="composer-actions">
            <n-button :class="{ 'btn-loading': pausing }" :disabled="!session || finished || sending" :loading="pausing" @click="togglePause">{{ paused ? '继续' : '暂停' }}</n-button>
            <n-button :disabled="!session || finished || sending || pausing" @click="endConfirmOpen = true">结束</n-button>
            <n-button v-if="!session?.settings?.full" :class="{ 'btn-loading': pendingAction === 'reveal' }" :disabled="(!active && !paused) || sending || pausing || session?.currentQuestionState !== 'unanswered'" :loading="pendingAction === 'reveal'" @click="act('reveal')">查看答案</n-button>
            <n-button :class="{ 'btn-loading': pendingAction === 'next' }" :disabled="(!active && !paused) || sending || pausing" :loading="pendingAction === 'next'" @click="act('next')">下一题</n-button>
            <n-button v-if="activeRequest" type="warning" :disabled="activeRequest.controller.signal.aborted" @click="stopGenerating">停止</n-button>
            <n-button v-else type="primary" :class="{ 'btn-loading': pendingAction === 'send' }" :disabled="!session || sending || !draft.trim() || pausing" :loading="pendingAction === 'send'" @click="send()">发送</n-button>
          </div>
        </div>
      </div>
    </section>

    <n-modal v-model:show="previewOpen" preset="card" style="width: 900px; max-width: 92vw" title="简历预览">
      <!-- eslint-disable-next-line vue/no-v-html -- markdown-it 以 html:false 渲染，已转义原始 HTML -->
      <div class="preview-body" v-html="renderMarkdown(previewText)" />
    </n-modal>

    <n-modal v-model:show="introOpen" preset="card" class="intro-scroll-card" style="width: 900px; max-width: 92vw" title="自我介绍">
      <n-select
        v-if="introFiles.length > 1"
        class="intro-switch"
        size="small"
        :value="introFile"
        :options="introFiles.map((item) => ({ label: item.name, value: item.file }))"
        :render-label="renderSelectLabel"
        :loading="introLoading"
        @update:value="openIntro"
      />
      <!-- eslint-disable-next-line vue/no-v-html -- markdown-it 以 html:false 渲染，已转义原始 HTML -->
      <div class="preview-body intro-dialog-preview" v-html="renderMarkdown(introText)" />
      <template #footer>
        <div class="intro-foot">
          <n-button size="small" @click="introOpen = false">关闭</n-button>
          <n-button size="small" type="primary" @click="introOpen = false; $router.push('/self-intro')">去调整</n-button>
        </div>
      </template>
    </n-modal>

    <n-modal v-model:show="endConfirmOpen" preset="dialog" title="结束本次面试？"
      :mask-closable="!sending && !discarding" :closable="!sending && !discarding">
      <div class="end-confirm-body">
        <p>已用 {{ timerText }} · 已回答 {{ session?.completedCount ?? 0 }} 题</p>

        <p><strong>保存</strong>后可以在「面试历史」里回看本场的题目、点评与总评。</p>
        <p><strong>不保存</strong>会直接丢弃本场会话记录，也不生成总评。</p>
      </div>
      <template #action>
        <n-button :disabled="sending || discarding" @click="endConfirmOpen = false">取消</n-button>
        <n-button type="warning" :class="{ 'btn-loading': discarding }" :disabled="sending || discarding" :loading="discarding" @click="endAndDiscard">不保存结束</n-button>
        <n-button type="primary" :class="{ 'btn-loading': sending }" :disabled="discarding" :loading="sending" @click="endAndSave">保存并结束</n-button>
      </template>
    </n-modal>

    <n-modal v-model:show="skipConfirmOpen" preset="dialog" :title="session?.settings?.full ? '这道题记为不会？' : '跳过这道题？'">
      <p v-if="session?.settings?.full">本题将按「不知道」记录，计 0 分并纳入本场成绩。面试结束后可查看点评和标准答案。</p>
      <p v-else>这道题还没有作答，也没有查看答案，跳过后它不会计入本场表现。</p>
      <template #action>
        <n-button :disabled="sending" @click="skipConfirmOpen = false">先留着</n-button>
        <n-button type="warning" :disabled="sending" @click="confirmSkip">{{ session?.settings?.full ? '按不会计分，继续' : '跳过，进入下一题' }}</n-button>
      </template>
    </n-modal>
  </div>
</template>
