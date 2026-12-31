import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AppErrorCode } from "../contracts/result";

/**
 * 本机 provider 的错误码借用 remote 的错误词汇；调用方（lease / remote 边界）按需翻译，
 * 不新增一套只有本机认识的码。
 */
export class LocalProviderError extends Error {
  constructor(
    readonly code: AppErrorCode,
    message = code as string,
  ) {
    super(message);
    this.name = "LocalProviderError";
  }
}

export const LOCAL_PATH_MAX_LENGTH = 4096;

/**
 * 路径是 root-relative 的。绝对路径、`..` 段和越过 root 的规范化结果都拒绝：
 * 这层只做词法裁决，符号链接逃逸由 `openRootRelative` 的 realpath + O_NOFOLLOW 兜住。
 */
export function resolveRootRelativePath(root: string, input: string): string {
  if (input.length === 0) throw new LocalProviderError("directory_unavailable", "路径不能为空");
  if (input.length > LOCAL_PATH_MAX_LENGTH) {
    throw new LocalProviderError("directory_unavailable", "路径过长");
  }
  if (input.includes("\0") || /[\r\n]/.test(input)) {
    throw new LocalProviderError("directory_unavailable", "路径含非法字符");
  }
  if (isAbsolute(input)) {
    throw new LocalProviderError("directory_unavailable", "路径必须是相对 Project root 的路径");
  }
  if (input.split("/").includes("..")) {
    throw new LocalProviderError("directory_unavailable", "路径不能包含 ..");
  }
  const target = resolve(root, input);
  assertInsideRoot(root, target);
  return target;
}

export function assertInsideRoot(root: string, target: string): void {
  if (target !== root && !target.startsWith(root + sep)) {
    throw new LocalProviderError("directory_unavailable", "路径逃出 Project root");
  }
}

function realRootParent(root: string, target: string): string {
  let parent: string;
  try {
    parent = realpathSync(dirname(target));
  } catch {
    throw new LocalProviderError("directory_unavailable", "目录不存在或不可读");
  }
  assertInsideRoot(realpathSync(root), parent);
  return parent;
}

/** 打开 root 内的文件：父目录先过 realpath 检查，末段用 O_NOFOLLOW 拒绝符号链接。 */
export function openRootRelative(
  root: string,
  input: string,
  flags: number,
  mode = 0o600,
): { fd: number; path: string } {
  const target = resolveRootRelativePath(root, input);
  const parent = realRootParent(root, target);
  const path = join(parent, basename(target));
  try {
    return { fd: openSync(path, flags | constants.O_NOFOLLOW, mode), path };
  } catch {
    throw new LocalProviderError("directory_unavailable", "文件不可用");
  }
}

export function readRootRelative(
  root: string,
  input: string,
  maxBytes: number,
): { content: string; truncated: boolean; bytesRead: number } {
  const { fd } = openRootRelative(root, input, constants.O_RDONLY);
  try {
    const size = fstatSync(fd).size;
    const budget = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(budget);
    let offset = 0;
    while (offset < budget) {
      const read = readSync(fd, buffer, offset, budget - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return {
      content: buffer.subarray(0, offset).toString("utf8"),
      truncated: size > offset,
      bytesRead: offset,
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * Creates missing parent directories one component at a time, rejecting any
 * symlink or non-directory component. A lexical `..` check is not enough: a
 * symlink inside the root can otherwise redirect `mkdir -p` outside it.
 */
function ensureParentWithinRoot(root: string, target: string): string {
  const lexicalRoot = resolve(root);
  const relativeParent = relative(lexicalRoot, dirname(target));
  if (relativeParent.startsWith("..") || isAbsolute(relativeParent)) {
    throw new LocalProviderError("directory_unavailable", "路径逃出 Project root");
  }
  const realRoot = realpathSync(lexicalRoot);
  let current = realRoot;
  for (const part of relativeParent.split(sep).filter(Boolean)) {
    const next = join(current, part);
    let stat: ReturnType<typeof lstatSync> | undefined;
    try {
      stat = lstatSync(next);
    } catch {
      stat = undefined;
    }
    if (stat) {
      if (stat.isSymbolicLink()) {
        throw new LocalProviderError("directory_unavailable", "路径包含符号链接");
      }
      if (!stat.isDirectory()) {
        throw new LocalProviderError("directory_unavailable", "路径包含非目录");
      }
    } else {
      mkdirSync(next, { mode: 0o700 });
    }
    const realNext = realpathSync(next);
    assertInsideRoot(realRoot, realNext);
    current = realNext;
  }
  return current;
}

export function writeRootRelative(
  root: string,
  input: string,
  content: string,
  mode: "overwrite" | "append",
): number {
  const target = resolveRootRelativePath(root, input);
  const parent = ensureParentWithinRoot(root, target);
  const path = join(parent, basename(target));
  const flags =
    mode === "append"
      ? constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND
      : constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC;
  const fd = openSync(path, flags | constants.O_NOFOLLOW, 0o600);
  try {
    const bytes = Buffer.from(content, "utf8");
    return writeAll(fd, bytes);
  } finally {
    closeSync(fd);
  }
}

function writeAll(fd: number, bytes: Buffer): number {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const written = writeSync(fd, bytes, offset, bytes.byteLength - offset);
    if (written <= 0) throw new LocalProviderError("directory_unavailable", "写入失败");
    offset += written;
  }
  return offset;
}

export function startTokenOf(pid: number): string | null {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const tail = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return tail[19] ?? null;
    } catch {
      return null;
    }
  }
  try {
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const token = out.trim();
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

/**
 * 僵尸进程还占着 pid：drain 会同步阻塞事件循环，Node 来不及回收子进程，所以不能只靠
 * kill(pid, 0)，必须看 ps 的状态位。
 */
export function isProcessAlive(pid: number): boolean {
  try {
    const result = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
    const stat = result.stdout.trim();
    if (result.status !== 0 || stat.length === 0) return false;
    return !stat.startsWith("Z");
  } catch {
    return false;
  }
}

/** 子进程以 detached 启动，pid 即组长；先打组，组不在了再退回单进程。 */
export function signalProcessGroup(pid: number, pgid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

export function waitForProcessesGone(pids: readonly number[], timeoutMs: number): number[] {
  // 参与判断的是轮次而非挂钟：同步等待里不读时钟，超时预算就按 25ms 一轮折算。
  const attempts = Math.max(1, Math.ceil(timeoutMs / 25));
  let alive = pids.filter(isProcessAlive);
  for (let attempt = 0; attempt < attempts && alive.length > 0; attempt += 1) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    alive = alive.filter(isProcessAlive);
  }
  return alive;
}

export function readProcessCommand(pid: number): string {
  if (process.platform === "linux") {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
    } catch {
      return "";
    }
  }
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

export type LiveLocalProcess = {
  executionId: string;
  projectId: string;
  environmentId: string;
  pid: number;
  pgid: number;
  startToken: string;
  command: string;
};

const live = new Map<string, LiveLocalProcess>();

export function registerLocalProcess(process: LiveLocalProcess): void {
  live.set(process.executionId, process);
}

export function unregisterLocalProcess(executionId: string): void {
  live.delete(executionId);
}

export function localProcessFor(executionId: string): LiveLocalProcess | undefined {
  return live.get(executionId);
}

export function liveProcessesFor(projectId: string, environmentId: string): LiveLocalProcess[] {
  return [...live.values()].filter(
    (entry) => entry.projectId === projectId && entry.environmentId === environmentId,
  );
}
