import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { config } from "../server/infra/config/index.ts";
import { InterviewAgent } from "../server/modules/interview/interviewer.ts";
import { backfillFrameworks, frameworkRows, needsModelFramework } from "../server/modules/interview/framework-backfill.ts";

const apply = process.argv.includes("--apply");
/** --all：连模型已经判过的题也重判一遍（提示词调整后重刷存量） */
const all = process.argv.includes("--all");
const db = new DatabaseSync(config.databasePath);
try {
  const rows = frameworkRows(db);
  const pending = all ? rows : rows.filter(needsModelFramework);
  console.log(JSON.stringify({ total: rows.length, needsModel: pending.length, mode: apply ? "apply" : "dry-run", all }));
  if (apply && pending.length) {
    // 数据留在 git 忽略的私有 data 目录；备份供人工回滚使用，不写入公开仓库。
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupPath = path.join(config.dataDir, `framework-payload-backup-${stamp}.json`);
    const activeSessions = db.prepare("SELECT id,current_question AS currentQuestion FROM sessions WHERE status IN ('active','paused')")
      .all();
    fs.writeFileSync(backupPath, JSON.stringify({ messages: pending.map(({ id, payload }) => ({ id, payload })), activeSessions }), { flag: "wx", mode: 0o600 });
    const agent = new InterviewAgent({ config: config.chat, questionIndex: { topics: () => [] } });
    const result = await backfillFrameworks(db, rows, (question) => agent.chooseFramework(question), all);
    console.log(JSON.stringify({ updated: result.updated, failed: result.failed.length, failedIds: result.failed, backup: path.basename(backupPath) }));
    if (result.failed.length) process.exitCode = 1;
  }
} finally { db.close(); }
