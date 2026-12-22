import assert from "node:assert/strict";
import test from "node:test";

import { clearAutoPaused, isAutoPaused, markAutoPaused, trackAutoPause, waitForAutoPause } from "../../web/lib/auto-pause.ts";

function installStorage(): void {
  const data = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, String(value)); },
      removeItem: (key: string) => { data.delete(key); },
    },
  });
}

test("自动暂停标记只对对应会话生效", () => {
  installStorage();
  markAutoPaused("s1");
  assert.equal(isAutoPaused("s1"), true);
  assert.equal(isAutoPaused("s2"), false);
  clearAutoPaused("s2");
  assert.equal(isAutoPaused("s1"), true, "别的会话不能清掉当前标记");
  clearAutoPaused("s1");
  assert.equal(isAutoPaused("s1"), false);
});

test("切路由回来的新页面会等旧页面发出的暂停请求落地再读状态", async () => {
  installStorage();
  let releasePause!: () => void;
  trackAutoPause(new Promise<void>((resolve) => { releasePause = resolve; }));
  let resumed = false;
  const waiting = waitForAutoPause().then(() => { resumed = true; });
  await Promise.resolve();
  assert.equal(resumed, false, "暂停还没落地时不能提前判定为进行中");
  releasePause();
  await waiting;
  assert.equal(resumed, true);
});

test("没有暂停请求在跑时等待立即返回，不会卡住", async () => {
  installStorage();
  await waitForAutoPause();
  let done = false;
  trackAutoPause(Promise.resolve());
  await waitForAutoPause().then(() => { done = true; });
  assert.equal(done, true);
});
