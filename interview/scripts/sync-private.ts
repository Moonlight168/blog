import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

/**
 * 启动前把本地的 src/private 同步到最新。
 *
 * 本机直连 GitHub 的 SSH 会超时（见 src/private/ops/远程服务器与部署.md），
 * 服务器上又有 cron 每 5 分钟把 src/private 和 origin 对齐，
 * 所以直接从服务器把仓库 fetch 回来，绕开本机到 GitHub 那一段。
 * 只做 fast-forward：本地有未提交改动就跳过，自动 stash/merge 会留下冲突标记。
 */
const run = promisify(execFile);
const PRIVATE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/private");
const SERVER_REPO = "tencent-ubuntu24:/srv/interview/blog/src/private";
const OP_TIMEOUT_MS = 30_000;

function git(args: string[]) {
  return run("git", args, { cwd: PRIVATE_DIR, timeout: OP_TIMEOUT_MS, windowsHide: true });
}

async function head(): Promise<string> {
  const { stdout } = await git(["rev-parse", "--short", "HEAD"]);
  return stdout.trim();
}

async function main(): Promise<void> {
  try {
    const { stdout: status } = await git(["status", "--porcelain", "--untracked-files=no"]);
    if (status.trim()) {
      process.stdout.write("private 同步跳过：工作区有未提交改动\n");
      return;
    }

    const before = await head();
    await git(["fetch", "--quiet", SERVER_REPO, "master"]);
    await git(["merge", "--ff-only", "--quiet", "FETCH_HEAD"]);

    const after = await head();
    process.stdout.write(before === after ? "private 已是最新\n" : `private 已更新 ${before} -> ${after}\n`);
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
    process.stdout.write(`private 同步失败（不影响启动）：${reason}\n`);
  }
}

await main();
