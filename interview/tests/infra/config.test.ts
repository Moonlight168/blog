import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

const CONFIG_URL = pathToFileURL(path.resolve(fileURLToPath(import.meta.url), "../../../server/infra/config/index.ts")).href;

/** config 在 import 时就读环境变量，子进程跑一份保证拿到干净的状态 */
function loadConfig(env: Record<string, string>): { asr: { baseUrl: string; apiKey: string; model: string } } {
  const script = `import { config } from "${CONFIG_URL}"; process.stdout.write(JSON.stringify({ asr: config.asr }));`;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, ...env },
    encoding: "utf8",
  }));
}

describe("ASR 配置", () => {
  it("不回退到 embedding 的配置：没显式配 INTERVIEW_ASR_* 就是未配置", () => {
    const config = loadConfig({
      INTERVIEW_EMBEDDING_API_KEY: "sk-embedding", INTERVIEW_EMBEDDING_BASE_URL: "https://api.siliconflow.cn/v1",
      INTERVIEW_ASR_API_KEY: "", INTERVIEW_ASR_BASE_URL: "",
    });
    assert.equal(config.asr.baseUrl, "", "baseUrl 不该偷用 embedding 的");
    assert.equal(config.asr.apiKey, "", "apiKey 不该偷用 embedding 的");
  });

  it("显式配置了 INTERVIEW_ASR_* 才启用", () => {
    const config = loadConfig({ INTERVIEW_ASR_BASE_URL: "https://asr.example.com/v1", INTERVIEW_ASR_API_KEY: "sk-asr" });
    assert.equal(config.asr.baseUrl, "https://asr.example.com/v1");
    assert.equal(config.asr.apiKey, "sk-asr");
    assert.ok(config.asr.model.length > 0, "模型有默认值");
  });
});
