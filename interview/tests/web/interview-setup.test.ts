import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";
import { computed, ref } from "vue";

const source = fs.readFileSync(new URL("../../web/pages/InterviewWorkspace.vue", import.meta.url), "utf8");
const compile = (code: string) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

test("结束后左侧可配置下一场，右侧仍显示本场岗位", () => {
  const section = [
    /const (?:active|paused|finished|locked|displayResumePath) = computed\([^\n]+/g,
    /const (?:selectedJob|sessionTitle) = computed\(\(\) => \{[\s\S]*?\n\}\);/g,
  ].flatMap((pattern) => [...source.matchAll(pattern)].map(([snippet]) => snippet)).join("\n");
  const session = ref({ status: "active", mode: "jd", resumePath: "original.html", jdPath: "original.md" });
  const deps = {
    session, computed, sending: ref(false), starting: ref(false),
    resumePath: ref("next.html"), jdPath: ref("next.md"),
    jobLabel: (value: string) => value.replace(/\.md$/, ""),
  };
  const page = new Function(...Object.keys(deps), compile(section) + "\nreturn { locked, selectedJob, sessionTitle, displayResumePath };")(...Object.values(deps));
  for (const status of ["active", "paused"]) {
    session.value.status = status;
    assert.equal(page.locked.value, true);
    assert.equal(page.selectedJob.value, "original.md");
    assert.equal(page.displayResumePath.value, "original.html");
  }
  session.value.status = "completed";
  assert.equal(page.locked.value, false);
  assert.equal(page.selectedJob.value, "next.md");
  assert.equal(page.displayResumePath.value, "next.html");
  assert.equal(page.sessionTitle.value, "岗位定制 · original");
  deps.starting.value = true;
  assert.equal(page.locked.value, true);
});

test("使用左侧新配置开场，首题加载成功后才切换到新会话", async () => {
  const snippet = source.match(/async function start\(\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(snippet);
  const oldSession = { id: "old", status: "completed" };
  const oldMessages = [{ kind: "summary", content: "上场总评" }];
  const newSession = { id: "new", status: "active" };
  const newMessages = [{ kind: "question", content: "首题" }];
  let complete!: (value: { session: typeof newSession; messages: typeof newMessages }) => void;
  const deps = {
    session: ref(oldSession), messages: ref(oldMessages), sending: ref(false), starting: ref(false), locked: ref(false),
    resumePath: ref("next.html"), selectedJob: ref("next.md"), selectedMode: ref("jd"), full: ref(false), jdMode: ref(true),
    settings: ref({}), showKnowledgeScope: ref(false), showResumeFocus: ref(false), draft: ref("上一场的草稿"),
    spokenThrough: ref(20), API: { interviews: "interviews" }, toast: { warning: assert.fail, error: assert.fail },
    cancelCapture() {}, stopSpeak() {}, localStorage: { setItem() {} }, scrollBottom: async () => {},
    api: async (_url: string, options: { body: string }) => {
      const body = JSON.parse(options.body);
      assert.equal(body.resumePath, "next.html");
      assert.equal(body.jdPath, "next.md");
      return new Promise<typeof newSession | { session: typeof newSession; messages: typeof newMessages }>((resolve) => { complete = resolve; });
    },
  };
  const start = new Function(...Object.keys(deps), compile(snippet) + "\nreturn start;")(...Object.values(deps));
  const pending = start();
  assert.equal(deps.starting.value, true);
  assert.deepEqual(deps.session.value, oldSession);
  assert.deepEqual(deps.messages.value, oldMessages);
  complete({ session: newSession, messages: newMessages });
  await pending;
  assert.deepEqual(deps.session.value, newSession);
  assert.deepEqual(deps.messages.value, newMessages);
  assert.equal(deps.draft.value, "");
  assert.equal(deps.starting.value, false);
});
