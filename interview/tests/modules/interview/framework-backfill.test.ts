import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { addMessage, openDatabase, saveSession } from "../../../server/db/index.ts";
import { backfillFrameworks, frameworkRows, needsModelFramework } from "../../../server/modules/interview/framework-backfill.ts";
import { makeSession } from "../../helpers/factories.ts";

test("旧题由模型补选框架，保留其他元数据并更新当前题", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "framework-backfill-"));
  const db = openDatabase(path.join(dir, "test.sqlite"));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const prompt = "你在星辰系统里具体怎么加锁和释放？";
  const session = makeSession({ currentQuestion: { title: prompt, prompt, framework: "conclusion" } });
  saveSession(db, session);
  addMessage(db, session.id, { role: "assistant", kind: "question", content: prompt, payload: { category: "数据库 / redis", framework: "conclusion" } });
  const rows = frameworkRows(db);
  assert.equal(rows.filter(needsModelFramework).length, 1);
  const result = await backfillFrameworks(db, rows, async (question) => {
    assert.equal(question, prompt);
    return "process";
  });
  assert.deepEqual(result, { updated: 1, failed: [] });
  const payload = JSON.parse(String(db.prepare("SELECT payload FROM messages WHERE id=?").get(rows[0].id)?.payload));
  assert.deepEqual(payload, { category: "数据库 / redis", framework: "process", frameworkSource: "model" });
  const current = JSON.parse(String(db.prepare("SELECT current_question FROM sessions WHERE id=?").get(session.id)?.current_question));
  assert.equal(current.framework, "process");
  assert.equal(frameworkRows(db).filter(needsModelFramework).length, 0);
});

test("force 时连模型已判过的题也重判", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "framework-backfill-"));
  const db = openDatabase(path.join(dir, "test.sqlite"));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const prompt = "Redis 分布式锁怎么实现？";
  const session = makeSession({ currentQuestion: { title: prompt, prompt } });
  saveSession(db, session);
  addMessage(db, session.id, { role: "assistant", kind: "question", content: prompt, payload: { framework: "tradeoff", frameworkSource: "model" } });
  const rows = frameworkRows(db);
  assert.equal(rows.filter(needsModelFramework).length, 0);

  const skipped = await backfillFrameworks(db, rows, async () => "process");
  assert.deepEqual(skipped, { updated: 0, failed: [] });

  const result = await backfillFrameworks(db, rows, async () => "process", true);
  assert.deepEqual(result, { updated: 1, failed: [] });
  const payload = JSON.parse(String(db.prepare("SELECT payload FROM messages WHERE id=?").get(rows[0].id)?.payload));
  assert.equal(payload.framework, "process");
  assert.equal(payload.frameworkSource, "model");
});
