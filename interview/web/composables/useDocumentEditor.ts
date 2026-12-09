import { computed, nextTick, onScopeDispose, ref, watch } from "vue";
import { useMessage } from "naive-ui";

import { api, apiStream } from "../api/index.ts";
import { API, type DocumentKind } from "../../shared/routes.ts";
import { EVENT } from "../../shared/events.ts";

/**
 * 后台还在改稿的文档键。
 *
 * 改稿途中切走导航时请求不中断（见 revise 的说明），它完成后会往 localStorage 写结果；
 * 回到页面靠这个集合判断「要不要等一份还没回来的回复」。放在模块级，卸载后的旧请求
 * 与重新挂载的新实例才能看到同一份状态。
 */
const backgroundRevising = new Set<string>();

/**
 * 两个编辑页共用的那一套：未保存语义、版本栈、对话 + 流式改稿、放弃改动、历史面板状态。
 *
 * 原先这些在 ResumeEditor 和 SelfIntro 里各写一遍（两页 59 个 script 成员里 43 个同名），
 * 改一处要记得改两处。页面各自保留自己特有的部分：
 * 简历那边是 PDF 预览 / 导出 / 分栏，自我介绍那边是 markdown 预览。
 *
 * **返回的 ref 由页面按原名解构**（`const { content: html, ... } = useDocumentEditor(...)`），
 * 这样模板一个字都不用改。
 */

/** 服务端从提交信息里拆好的字段（见 server/infra/git/subject.ts） */
export interface Commit {
  hash: string; date: string; subject: string; added: number; deleted: number;
  version: string; title: string; points: string[]; dateText: string; dateFull: string;
}

export interface ReviseScope {
  /** 参考简历的绝对路径；空串等于不指定 */
  resumePath?: string;
  /** 目标岗位 JD 的绝对路径；空串等于不指定 */
  jobPath?: string;
}

export interface ReviseContext {
  changed: boolean;
  /** 改之前的内容（自我介绍用它判断链路锚点有没有被弄丢） */
  before: string;
  /** 改之后的内容 */
  after: string;
  /** 模型自己说的话 */
  reply: string;
  action: string;
}

export interface DocumentEditorOptions {
  kind: DocumentKind;
  /** 恢复 / 放弃改动之后刷新预览（简历要重渲染 PDF） */
  afterRestore?: () => void | Promise<void>;
  /** 改稿回来之后（简历刷 PDF；自我介绍切回预览） */
  afterRevise?: (changed: boolean) => void | Promise<void>;
  /** 阅读历史某一版（两边渲染方式不同，各自实现） */
  previewCommit?: (hash: string) => void | Promise<void>;
  /**
   * 决定「助手那条消息」显示什么。
   * 自我介绍用它把「链路锚点丢了」这件事说出来；简历用默认文案。
   */
  replyText?: (ctx: ReviseContext) => string;
}

export function useDocumentEditor({ kind, afterRestore, afterRevise, previewCommit, replyText }: DocumentEditorOptions) {
  const toast = useMessage();

  // ---- 当前文档 ----
  /** 正文。页面解构成 html / markdown 用 */
  const content = ref("");
  const file = ref("");
  const name = ref("");
  const filePath = ref("");

  /**
   * 「盘上有还没提交的改动」—— 由服务端按 git 算，刷新也带得回来。
   *
   * 这是「未保存」的**唯一**判据。编辑器没有「缓冲区」这一层：网页里敲的字和
   * AI 改的字都直接落在同一个文件上（git 的工作区），点「保存」才提交。
   * 于是也就不需要「内容是不是外部改的」这种区分 —— 盘上是什么就是什么。
   */
  const uncommitted = ref(false);

  /**
   * 载入 / 重新载入之后把状态一次性对齐。
   *
   * **对话必须在这里读、不能在页面里提前读**：chatKey() 是按 file 拼的，
   * 文件还没定下来时读到的键是上一份的（首次是空后缀），拿到空数组本身是一次变化，
   * 会触发下面的 deep watcher 把 [] 写进**正确**的那把键 —— 等于打开页面就清空对话。
   */
  function applyLoaded(next: { file: string; name: string; path: string; content: string; uncommitted: boolean }) {
    file.value = next.file;
    name.value = next.name;
    filePath.value = next.path;
    content.value = next.content;
    uncommitted.value = next.uncommitted;
    resetVersions(next.content);
    loadChat();
    followBackgroundRevise();
    void followServerRevise(next.file);
    // 载入历史对话默认停在最新一条，和面试对话保持一致
    void nextTick(() => {
      const box = chatBox.value;
      if (!box) return;
      box.scrollTo({ top: box.scrollHeight });
      // 首屏字体/布局算完后高度还会变，再对一次，别停在半中间
      window.setTimeout(() => box.scrollTo({ top: box.scrollHeight }), 60);
    });
  }

  // ---- 边改边落盘 ----
  /** 停手多久之后把内容写进文件。防抖不是限制用户，是别让每个按键都发一次 HTTP */
  const WRITE_DEBOUNCE_MS = 500;
  let writeTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * 排队中、还没发出去的那一次写。
   *
   * **必须在排队时就把「哪个文件、写什么内容」定下来**，不能在发送时才去读
   * `file.value` / `content.value`：用户完全可能在这 500ms 里切到另一份稿子，
   * 那时这两个已经指向新文件了 —— 会把上一份的内容写进新文件里（实测丢过数据）。
   */
  let pending: { file: string; content: string } | null = null;
  /** 正在飞的那次写盘；新的写要等它落地，否则旧内容可能后到、把新的盖回去 */
  let writing: Promise<boolean> | null = null;

  function scheduleWrite() {
    clearTimeout(writeTimer);
    pending = { file: file.value, content: content.value };
    writeTimer = setTimeout(() => { void flushToDisk(); }, WRITE_DEBOUNCE_MS);
  }

  /**
   * 把排队中的那一次写出去 —— **只写，不提交**。
   *
   * 没有排队中的写就什么都不做（不是"把当前内容写一遍"）。切文件前调它一次，
   * 保证刚敲的字跟着它**自己的**文件落盘，而不是被新文件顶掉。
   */
  async function flushToDisk(): Promise<boolean> {
    clearTimeout(writeTimer);
    writeTimer = undefined;
    const job = pending;
    pending = null;
    if (!job?.file) return false;
    if (writing) await writing;

    const payload = kind === "resume"
      ? { file: job.file, html: job.content, commit: false }
      : { file: job.file, markdown: job.content, commit: false };
    const task = api<{ uncommitted: boolean }>(API.document(kind), { method: "POST", body: JSON.stringify(payload) })
      .then((data) => {
        // 已经切到别的文件了就别拿这份的结果去覆盖界面上的状态
        if (job.file === file.value) uncommitted.value = data.uncommitted;
        return true;
      })
      .catch((error) => {
        // 落盘失败要让用户知道：不然他以为改的都在盘上，其实只在浏览器内存里
        toast.error(`写盘失败：${(error as Error).message}`);
        return false;
      })
      .finally(() => { writing = null; });
    writing = task;
    return task;
  }

  // ---- 回撤 / 前进 ----
  /**
   * 模型改写、历史回滚都立即入栈；手动输入等停手 800ms 再入栈，
   * 否则每敲一个字都压一个版本，回撤一次只退一个字符。
   */
  const versions = ref<string[]>([]);
  const cursor = ref(-1);
  let snapshotTimer = 0;

  function resetVersions(value: string) { versions.value = [value]; cursor.value = 0; }
  function pushVersion(value: string) {
    if (versions.value[cursor.value] === value) return;
    versions.value = [...versions.value.slice(0, cursor.value + 1), value];
    cursor.value = versions.value.length - 1;
  }
  /** 切模式或点回撤前，先把还在防抖里的这次输入落栈 */
  function flushVersion() { window.clearTimeout(snapshotTimer); pushVersion(content.value); }
  const canUndo = computed(() => cursor.value > 0);
  const canRedo = computed(() => cursor.value >= 0 && cursor.value < versions.value.length - 1);

  async function undo() {
    if (blockedWhileBusy()) return;
    flushVersion();
    if (!canUndo.value) return;
    cursor.value -= 1;
    content.value = versions.value[cursor.value];
    scheduleWrite();
    await afterRestore?.();
  }
  async function redo() {
    if (blockedWhileBusy()) return;
    flushVersion();
    if (!canRedo.value) return;
    cursor.value += 1;
    content.value = versions.value[cursor.value];
    scheduleWrite();
    await afterRestore?.();
  }
  function onInput(event: Event) {
    content.value = (event.target as HTMLTextAreaElement).value;
    window.clearTimeout(snapshotTimer);
    snapshotTimer = window.setTimeout(() => pushVersion(content.value), 800);
    scheduleWrite();
  }

  /** 预览栏是否切到编辑态 */
  const editing = ref(false);
  function toggleEditing() {
    if (blockedWhileBusy()) return;
    flushVersion();
    editing.value = !editing.value;
  }

  /**
   * 把文件重新读一遍，编辑器跟着走。两处需要它：
   * - **刷新预览之前**：否则渲染的是内存里那份
   * - **让 AI 改之前**：模型基于盘上那份改，编辑器得先和它对齐
   *
   * 先 flushToDisk 把还在防抖里的输入落下去 —— 否则刚敲的那几下会被读回来的旧内容盖掉。
   * 落盘之后两边内容一致，读回来的不一样就说明**是别处改的**，如实重新载入。
   */
  async function syncFromDisk(signal?: AbortSignal): Promise<boolean> {
    if (!file.value) return false;
    const requestedFile = file.value;
    const requestedContent = content.value;
    await flushToDisk();
    const latest = await api<{ html?: string; markdown?: string; uncommitted: boolean }>(
      `${API.document(kind)}?file=${encodeURIComponent(file.value)}`,
      { signal },
    );
    const next = (kind === "resume" ? latest.html : latest.markdown) ?? "";
    uncommitted.value = latest.uncommitted;
    // 读盘期间用户又敲了字或换了文件：这份响应已经过期，不能把新输入盖掉
    if (file.value !== requestedFile || content.value !== requestedContent) return false;
    if (next === content.value) return false;
    content.value = next;
    resetVersions(next);
    toast.info("文件在编辑器外被改过，已重新载入");
    return true;
  }

  // ---- 对话（按文件存在本地）----
  const instruction = ref("");
  // action 要留着：下一轮把它还原成模型当初吐出的 JSON 形状再发回去，
  // 混散文进 JSON 模式的对话会让模型返回空内容（实测 40% 概率）
  const chatLog = ref<{ role: "user" | "assistant"; text: string; error?: boolean; action?: "revise" | "answer" }[]>([]);
  const clearChatOpen = ref(false);
  const chatBox = ref<HTMLElement | null>(null);

  /**
   * 更早那些轮的滚动摘要，以及它已经覆盖到第几条。
   *
   * 历史只发最近几条；再往前的要是**直接丢掉**，用户早先提过的偏好和约束就没了——
   * 那些在正文里看不出来（「链路锚点那行别动」「收尾别加联系方式」），一丢后面几轮就开始自相矛盾。
   */
  const chatSummary = ref("");
  const chatSummaryCount = ref(0);
  const chatKey = () => `${kind}-chat:${file.value}`;
  const chatSummaryKey = () => `${kind}-chat-summary:${file.value}`;

  function loadChat() {
    try {
      chatLog.value = JSON.parse(localStorage.getItem(chatKey()) ?? "[]");
    } catch {
      chatLog.value = [];        // 存的东西坏了就当没有，别拦着页面
    }
    try {
      const stored = JSON.parse(localStorage.getItem(chatSummaryKey()) ?? "null");
      chatSummary.value = typeof stored?.summary === "string" ? stored.summary : "";
      chatSummaryCount.value = Number.isInteger(stored?.count) && stored.count >= 0 ? stored.count : 0;
    } catch {
      chatSummary.value = "";
      chatSummaryCount.value = 0;
    }
  }
  function saveChatSummary() {
    if (!file.value) return;
    try {
      localStorage.setItem(chatSummaryKey(), JSON.stringify({ summary: chatSummary.value, count: chatSummaryCount.value }));
    } catch { /* 存不下不该影响正在进行的对话，下次重新压一遍就是 */ }
  }
  const clearingChat = ref(false);
  /** 服务端模型历史清除成功后才清界面记录，稿件与 Git 版本不受影响。 */
  async function clearChat() {
    if (blockedWhileBusy() || !file.value) return;
    clearingChat.value = true;
    try {
      await api(API.documentResetChat(kind), { method: "POST", body: JSON.stringify({ file: file.value }) });
      chatLog.value = [];
      chatSummary.value = "";
      chatSummaryCount.value = 0;
      try { localStorage.removeItem(chatSummaryKey()); } catch { /* 存储不可用不影响已清除的模型历史 */ }
      clearChatOpen.value = false;
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      clearingChat.value = false;
    }
  }

  /**
   * 把对话记录写进 localStorage。
   *
   * 参数带 key：后台改稿完成时，旧组件的 watch 已经随组件销毁停了，
   * 只能在 finally 里显式调一次，而且必须写回它当初对应的那份文件。
   */
  function persistChat(key = chatKey()) {
    try { localStorage.setItem(key, JSON.stringify(chatLog.value)); }
    catch { /* 配额满不该影响正在进行的对话 */ }
  }

  watch(chatLog, () => persistChat(), { deep: true });

  /**
   * 回到页面时如果上一轮的改稿还在后台跑，每 2 秒看一次结果是否已经落盘；
   * 落了就读回来接手显示，否则用户会以为回复丢了。
   */
  let followTimer: ReturnType<typeof setInterval> | undefined;
  function followBackgroundRevise() {
    const key = chatKey();
    if (followTimer || !backgroundRevising.has(key)) return;
    followTimer = setInterval(() => {
      if (backgroundRevising.has(key)) return;
      if (followTimer) clearInterval(followTimer);
      followTimer = undefined;
      // 用户回来后又发起了新一轮，别拿旧结果盖掉正在进行的这一轮
      if (!revising.value) loadChat();
    }, 2_000);
  }
  onScopeDispose(() => { if (followTimer) clearInterval(followTimer); });

  /** 从后台切回前台时，把旧页面可能写进 localStorage 的新记录读回来 */
  function onVisible() {
    if (document.visibilityState === "visible" && file.value && !revising.value) loadChat();
  }
  document.addEventListener("visibilitychange", onVisible);
  onScopeDispose(() => document.removeEventListener("visibilitychange", onVisible));

  // ---- 让 AI 改（流式）----
  const revising = ref(false);
  /**
   * 改稿进行中那条 AI 消息的正文。
   *
   * 它作为对话框里最后一条显示（不是挂在输入框下面）—— 先说「正在读文档…」，
   * 模型开始吐字后换成逐字上屏的内容，改完由真正的回复接替。
   * 改一次要 5～10 秒，只转圈用户不知道在干什么。
   */
  const reviseProgress = ref("");

  // 进度就是对话框最后一条，跟着它滚；否则用户在气泡长出可视区之后就看不到进展了
  watch(reviseProgress, () => {
    void nextTick(() => chatBox.value?.scrollTo({ top: chatBox.value.scrollHeight }));
  });

  /** 中断这次改稿；没在改就什么都不做 */
  let reviseAbort: AbortController | null = null;
  /**
   * 先让服务端中断这一轮，再断本地的流 —— 反过来的话服务端不知道要停，
   * 模型会继续改文件，这边却已经不再等它了。
   */
  async function abortRevise() {
    const target = file.value;
    if (!target) return;
    try { await api(API.documentCancel(kind), { method: "POST", body: JSON.stringify({ file: target }) }); }
    catch { /* 没在跑或已经结束，本地照断 */ }
    reviseAbort?.abort();
  }
  // 切走路由**不**中断改稿：模型往往是改到一半被打断的，半截稿子和丢失的回复
  // 比多等几十秒更糟。请求完成后会把结果写进 localStorage，回来能读到（见 backgroundRevising）。

  /**
   * 改完之后把盘上真实的样子读回来；返回**盘上是不是真的跟编辑器不一样**。
   *
   * 模型直接改文件，中断或失败时它可能已经改了一部分 —— 编辑器必须显示那个真实的中间态，
   * 而不是失败前的旧文本；否则用户一保存就把模型改的那部分盖回去，或者刷新后
   * 「凭空」多出一段改动。
   *
   * 盘上没变就**什么都不动** —— 否则每次失败的改稿都会白清掉用户的撤销栈。
   */
  async function reloadAfterRevise(): Promise<boolean> {
    if (!file.value) return false;
    try {
      const latest = await api<{ html?: string; markdown?: string; uncommitted: boolean }>(
        `${API.document(kind)}?file=${encodeURIComponent(file.value)}`,
      );
      const next = (kind === "resume" ? latest.html : latest.markdown) ?? "";
      uncommitted.value = latest.uncommitted;
      if (next === content.value) return false;
      content.value = next;
      resetVersions(next);
      await afterRestore?.();
      return true;
    } catch {
      return false;   // 读不回来就保持现状，用户还能点「放弃改动」退回去
    }
  }

  const REVISE_POLL_INTERVAL_MS = 3_000;
  const REVISE_POLL_ATTEMPTS = 40;
  const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

  /**
   * 等后台这一轮改稿结束。
   *
   * 连接断了不等于任务失败：服务端仍在改文件，改完会写结果。
   * 返回 null 表示服务端根本没收到这一轮（没网 / 请求没出去），调用方按失败处理；
   * 返回对象表示这一轮已经结束，error 是模型侧报的错（成功时为空）。
   */
  async function waitForBackgroundRevise(fileName: string): Promise<{ error?: string } | null> {
    for (let attempt = 0; attempt < REVISE_POLL_ATTEMPTS; attempt += 1) {
      const status = await api<{ running: boolean; finished: boolean; error?: string }>(
        `${API.documentReviseStatus(kind)}?file=${encodeURIComponent(fileName)}`,
      ).catch(() => null);
      if (!status) { await sleep(REVISE_POLL_INTERVAL_MS); continue; }
      if (status.finished) return { error: status.error };
      if (!status.running) return null;
      await sleep(REVISE_POLL_INTERVAL_MS);
    }
    return null;
  }

  /**
   * 页面重开 / 刷新后，服务端可能还在改这份文档：等它改完把盘上的内容读回来。
   * 只保证正文是最新的，不复述对话 —— 那条回复属于当时那个页面。
   */
  async function followServerRevise(fileName: string) {
    if (!fileName || backgroundRevising.has(chatKey())) return;
    const status = await api<{ running: boolean }>(
      `${API.documentReviseStatus(kind)}?file=${encodeURIComponent(fileName)}`,
    ).catch(() => null);
    if (!status?.running) return;
    const recovery = await waitForBackgroundRevise(fileName);
    if (!recovery || file.value !== fileName) return;
    await reloadAfterRevise();
    try { await afterRevise?.(true); } catch { /* 预览刷新失败不影响内容 */ }
  }

  async function revise(scope: ReviseScope = {}) {
    const ask = instruction.value.trim();
    if (!ask || revising.value) return;
    const controller = new AbortController();
    reviseAbort = controller;
    const requestedFile = file.value;
    const requestedContent = content.value;
    // 请求结束后（哪怕组件已经销毁、watch 停了）要写回它对应的那份文件，先把 key 固定下来
    const requestKey = chatKey();
    // 切后台时系统会掐断连接：记一下，失败后按「服务端还在改」处理
    let hiddenDuringRequest = false;
    const watchVisibility = () => { if (document.visibilityState === "hidden") hiddenDuringRequest = true; };
    document.addEventListener("visibilitychange", watchVisibility);
    backgroundRevising.add(requestKey);
    revising.value = true;
    reviseProgress.value = "正在读文档…";
    const before = content.value;
    let streamed = "";
    try {
      // 不用先判「编辑器里有没有没保存的东西」：手改和 AI 改动的是**同一个文件**，
      // syncFromDisk 会先把防抖里的输入落盘，模型看到的就是最新那份。
      try { await syncFromDisk(controller.signal); } catch { /* 读不到就按内存里的走，别为此拦住 */ }
      if (controller.signal.aborted) return { changed: false, before };
      instruction.value = "";      // 先清输入框，别让这句话一直挂着
      if (file.value !== requestedFile || content.value !== requestedContent) {
        return { changed: false, before };   // 读盘后文件已变，这条指令对不上了
      }
      const history = chatLog.value.slice(chatSummaryCount.value);
      chatLog.value.push({ role: "user", text: ask });
      const data = await apiStream<{ action: "revise" | "answer"; reply: string; html?: string; markdown?: string; uncommitted?: boolean }>(
        API.documentRevise(kind),
        { method: "POST", body: JSON.stringify({ file: file.value, instruction: ask, history, summary: chatSummary.value, stream: true, ...scope }), signal: controller.signal },
        (event) => {
          if (event.type === EVENT.tool) {
            reviseProgress.value = event.name === "read" || event.name === "bash" ? "正在读文档…" : "正在改文档…";
          }
          if (event.type === EVENT.draft && event.content) {
            // 增量片段，必须拼接
            streamed += event.content;
            reviseProgress.value = streamed;
          }
        },
      );
      if (typeof data.uncommitted === "boolean") uncommitted.value = data.uncommitted;
      const next = (kind === "resume" ? data.html : data.markdown) ?? "";
      const changed = data.action === "revise" && next !== "";
      // 等模型期间用户换了文件：这段回复属于上一个文件，不能贴到现在的编辑器上
      if (file.value !== requestedFile) return { changed: false, before };
      if (changed) {
        content.value = next;
        pushVersion(next);
      }
      const ctx: ReviseContext = { changed, before, after: next, reply: data.reply, action: data.action };
      chatLog.value.push({
        role: "assistant",
        action: data.action,
        text: replyText ? replyText(ctx) : defaultReplyText(ctx),
      });
      if (streamed || changed) {
        // 组件可能已经卸载（切走导航），页面侧的回调失败不该把成功当失败
        try { await afterRevise?.(changed); } catch { /* 预览刷新失败不影响这轮回复 */ }
      }
      return { changed, before };
    } catch (error) {
      // 「点停止」和「真的失败」都要走这里重新读盘：模型是**直接改文件**的，
      // 它可能在中断/报错之前已经改了一部分，而编辑器还停在旧文本上。
      const aborted = controller.signal.aborted;
      // 切后台、锁屏、网络抖动：连接没了但服务端还在改，等它改完直接载入，不算失败。
      // 真离线（navigator.onLine 为 false）不在这里等 —— 请求压根没发出去。
      if (!aborted && (hiddenDuringRequest || navigator.onLine)) {
        const recovery = await waitForBackgroundRevise(requestedFile);
        if (recovery) {
          const reloaded = file.value === requestedFile ? await reloadAfterRevise() : false;
          if (file.value === requestedFile) {
            const tail = reloaded ? "已保留改到的部分，不满意可「放弃改动」" : "";
            chatLog.value.push(recovery.error
              ? { role: "assistant", error: true, text: `${recovery.error}${tail ? `。${tail}` : ""}` }
              : { role: "assistant", text: "连接中断，AI 已在后台改完，内容已载入" });
            persistChat(requestKey);
            try { await afterRevise?.(reloaded); } catch { /* 预览刷新失败不影响内容 */ }
          }
          return { changed: false, before };
        }
      }
      const reloaded = await reloadAfterRevise();
      // 失败提示只说两句：为什么失败、现在盘上是什么状态。不解释不道歉。
      const tail = reloaded ? "已保留改到的部分，不满意可「放弃改动」" : "";
      chatLog.value.push(aborted
        ? { role: "assistant", text: reloaded ? `已停止。${tail}` : "已停止，文件没有改动。" }
        : { role: "assistant", error: true, text: `${(error as Error).message}${tail ? `。${tail}` : ""}` });
      return { changed: false, before };
    } finally {
      document.removeEventListener("visibilitychange", watchVisibility);
      reviseAbort = null;
      // 两句一起赋值，Vue 会合并成一次渲染 —— 不会闪一个空气泡
      revising.value = false;
      reviseProgress.value = "";
      backgroundRevising.delete(requestKey);
      // 切走导航时组件的 watch 已经停了，这里的显式保存是回复不丢的关键。
      // 同一实例里换了文件就跳过 —— 那时 chatLog 已经是另一份的记录了
      if (file.value === requestedFile) persistChat(requestKey);
    }
  }

function defaultReplyText({ changed, reply }: ReviseContext): string {
  return reply || (changed ? "改好了。" : "（模型这次没给出内容）");
}

  // ---- 保存 ----
  const saving = ref(false);
  async function save() {
    if (blockedWhileBusy()) return false;
    saving.value = true;
    // 排队中的那次落盘作废：下面这份快照就是最新内容，再发一次旧的反倒会把它盖回去
    clearTimeout(writeTimer);
    writeTimer = undefined;
    pending = null;
    // 这次保存要把「点下去那一刻的内容」提交上去，所以发的是这一份快照
    const sent = content.value;
    try {
      const payload = kind === "resume"
        ? { file: file.value, html: sent }
        : { file: file.value, markdown: sent };
      const data = await api<{ uncommitted: boolean; commit: { committed: boolean; hash?: string; reason?: string; unchanged?: boolean } }>(
        API.document(kind),
        { method: "POST", body: JSON.stringify(payload) },
      );
      // 未保存与否一律听服务端的（它按 git 算）：这样「提交失败」不会被误报成已保存 ——
      // 那会让用户以为存下来了，版本列表里却永远不会出现，刷新后连痕迹都没了。
      uncommitted.value = data.uncommitted;
      if (data.commit.committed || data.commit.unchanged) {
        toast.success(data.commit.committed ? `已保存 ${data.commit.hash}` : "已保存");
      } else {
        toast.warning(data.commit.reason ?? "保存失败，请稍后重试");
      }
      return true;
    } catch (error) {
      toast.error((error as Error).message);
      return false;
    } finally {
      saving.value = false;
    }
  }

  /**
   * 放弃改动：把工作区退回上次保存的样子。
   *
   * 这是「模型直接改文件、服务器不做任何校验」的逃生口 —— 模型改坏了就靠它。
   * 与 rollback 的区别：回滚到历史里挑的某一版；放弃改动直接回到 HEAD。
   */
  const discarding = ref(false);
  async function discard() {
    if (blockedWhileBusy()) return;
    discarding.value = true;
    try {
      const data = await api<{ html?: string; markdown?: string; mtime: number; uncommitted: boolean }>(
        API.documentDiscard(kind),
        { method: "POST", body: JSON.stringify({ file: file.value }) },
      );
      const next = (kind === "resume" ? data.html : data.markdown) ?? "";
      content.value = next;
      uncommitted.value = data.uncommitted;
      // 用 pushVersion 而不是 resetVersions：万一放弃错了，还能靠「← 回撤」找回来
      pushVersion(next);
      toast.success("已放弃改动，回到上次保存的那版");
    } catch (error) {
      toast.error((error as Error).message);
      return;
    } finally {
      discarding.value = false;
    }
    await afterRestore?.();
  }

  // ---- 历史版本 ----
  const historyOpen = ref(false);
  const historyLoading = ref(false);
  const commits = ref<Commit[]>([]);
  const previewHash = ref("");
  /** 回滚确认：拿不准改哪一版就不动手 */
  const rollbackOpen = ref(false);
  const rollbackTarget = ref<Commit | null>(null);
  const rollingBack = ref(false);

  async function openHistory() {
    historyOpen.value = true;
    previewHash.value = "";
    historyLoading.value = true;
    try {
      const data = await api<{ commits: Commit[] }>(`${API.documentHistory(kind)}?file=${encodeURIComponent(file.value)}`);
      commits.value = data.commits;
      if (commits.value[0]) await previewCommit?.(commits.value[0].hash);
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      historyLoading.value = false;
    }
  }

  function askRollback() {
    rollbackTarget.value = commits.value.find((item) => item.hash === previewHash.value) ?? null;
    if (rollbackTarget.value) rollbackOpen.value = true;
  }

  async function rollback(hash: string) {
    if (blockedWhileBusy()) return;
    rollingBack.value = true;
    const label = rollbackTarget.value ? `已恢复到 ${rollbackTarget.value.version}` : "已恢复";
    try {
      const data = await api<{ html?: string; markdown?: string; mtime: number; uncommitted: boolean }>(
        API.documentRollback(kind),
        { method: "POST", body: JSON.stringify({ file: file.value, hash }) },
      );
      content.value = (kind === "resume" ? data.html : data.markdown) ?? "";
      // uncommitted 由服务端按 git 照实算 —— 恢复到**最新那版**时它就是 false，
      // 盘上和 HEAD 一模一样，不该亮着「未保存」催人点保存。
      uncommitted.value = data.uncommitted;
      // 用 pushVersion 而不是 resetVersions：恢复不留提交，万一恢复错了，
      // 至少还能靠「← 回撤」把恢复前的内容找回来
      pushVersion(content.value);
      rollbackOpen.value = false;
      historyOpen.value = false;
      toast.success(`${label}，点「保存」才记进历史`);
    } catch (error) {
      toast.error((error as Error).message);
      return;                        // 恢复没成，别去刷一份对不上的预览
    } finally {
      rollingBack.value = false;
    }
    await afterRestore?.();
  }

  /**
   * 正在忙：模型在改 / 正在保存 / 正在放弃改动 / 正在回滚。
   * 这四种都会写盘或覆盖编辑器里的内容，所以它们期间该锁的必须锁。
   *
   * 只认 revising 是不够的 —— 保存期间打字同样不会进仓库，而界面上完全看不出来。
   */
  const busy = computed(() => revising.value || saving.value || discarding.value || rollingBack.value || clearingChat.value);

  /**
   * 忙的时候，本地那些会写盘 / 换文档 / 抽掉上下文的操作一律挡住。
   *
   * 为什么数据层也要挡，而不是只把按钮置灰：模型此刻正**直接改磁盘上那份文件**，
   * 保存则会把「发出去的那份」和编辑器里的新内容混起来。按钮置灰是给用户看的，这里是兜底。
   */
  function blockedWhileBusy(): boolean {
    if (!busy.value) return false;
    toast.warning(revising.value ? "AI 正在改这份文档 —— 等它改完，或点「停止」" : "这一步还没完成，稍等一下");
    return true;
  }

  return {
    content, file, name, filePath,
    uncommitted, flushToDisk,
    versions, cursor, canUndo, canRedo,
    pushVersion, resetVersions, flushVersion, undo, redo, onInput,
    editing, toggleEditing, syncFromDisk, applyLoaded,
    instruction, chatLog, clearChatOpen, chatBox, chatSummary, chatSummaryCount, loadChat, clearChat, saveChatSummary,
    revising, reviseProgress, revise, abortRevise,
    saving, save, discarding, discard, busy,
    historyOpen, historyLoading, commits, previewHash, rollbackOpen, rollbackTarget, rollingBack,
    openHistory, askRollback, rollback,
  };
}
