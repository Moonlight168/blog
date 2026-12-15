import fs from "node:fs";
import path from "node:path";
import { config } from "./config/index.ts";

const PROMPTS_DIR = path.join(config.appRoot, "prompts");
const CACHE_MS = 5_000;
const cache = new Map<string, { at: number; text: string }>();

export function promptPath(name: string): string {
  const [file, key, extra] = name.split("#");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_/-]*$/.test(file) || extra !== undefined || (key !== undefined && !/^[\w-]+$/.test(key))) {
    throw new Error(`无效的提示词名称：${name}`);
  }
  return path.join(PROMPTS_DIR, `${file}.${key === undefined ? "md" : "json"}`);
}

/** Markdown 规范或 JSON 任务模板；缺失时直接报错，避免静默丢失规则。 */
export function readPrompt(name: string): string {
  const now = Date.now();
  const hit = cache.get(name);
  if (hit && now - hit.at < CACHE_MS) return hit.text;
  const source = fs.readFileSync(promptPath(name), "utf8");
  const key = name.split("#")[1];
  const text = key === undefined ? source : JSON.parse(source)[key];
  if (typeof text !== "string") throw new Error(`提示词模板不存在：${name}`);
  cache.set(name, { at: now, text });
  return text;
}

/** 一次替换，资料里的占位符不会被再次解释。 */
export function renderPrompt(name: string, values: Record<string, unknown> = {}): string {
  return readPrompt(name).replace(/\{\{(\w+)\}\}/g, (_match, key: string) => {
    if (!Object.hasOwn(values, key)) throw new Error(`提示词 ${name} 缺少参数 ${key}`);
    return String(values[key]);
  });
}
