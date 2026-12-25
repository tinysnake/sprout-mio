import { spawn } from "node:child_process";
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";

const [executionId, runnerToken, stateDirectory, shellPath, shellKind = "sh"] =
  process.argv.slice(2);
const command = process.env.SPROUT_RUNNER_COMMAND ?? "";
/**
 * 调用语法跟着探测到的 shell 种类走，不假设 POSIX：PowerShell 7 与 Windows PowerShell
 * 共用 `-Command`，cmd 用 `/d /s /c`，其余 shell 保持 `-lc`。
 */
function invocation(path, kind, text) {
  if (kind === "pwsh" || kind === "powershell")
    return [path, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", text]];
  if (kind === "cmd") return [path, ["/d", "/s", "/c", text]];
  return [path, ["-lc", text]];
}

/** tmp + rename：读到的一半文件永远不会被当成事实。 */
function writeJson(directory, name, value) {
  const temporary = join(directory, `${name}.tmp`);
  const handle = openSync(temporary, "w", 0o600);
  try {
    writeSync(handle, JSON.stringify(value));
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  renameSync(temporary, join(directory, name));
}

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => {});

const directory = join(stateDirectory, "executions", executionId);
mkdirSync(directory, { recursive: true, mode: 0o700 });
const claim = {
  executionId,
  pid: process.pid,
  token: runnerToken,
  startedAt: new Date().toISOString(),
};
writeJson(directory, "runner.json", claim);

const child = spawn(...invocation(shellPath, shellKind, command), {
  stdio: "inherit",
  detached: process.platform !== "win32",
});
// 命令的 pid 单独记：工具面、页面与信号目标看到的是「命令」，不是这个包装进程。
writeJson(directory, "runner.json", { ...claim, childPid: child.pid ?? null });
const [code, signal] = await new Promise((resolve) => {
  child.once("error", () => resolve([127, null]));
  child.once("exit", (exitCode, exitSignal) => resolve([exitCode, exitSignal]));
});
writeJson(directory, "result.json", {
  executionId,
  exitCode: code,
  signal,
  exitedAt: new Date().toISOString(),
});
// 信号语义由 result.json 承载；进程退出码只用来让 Worker 立刻知道「子进程已停」。
process.exitCode = code ?? 1;
