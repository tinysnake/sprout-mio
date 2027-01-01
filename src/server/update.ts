import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import type {
  RunningRunSummary,
  UpdateLastState,
  UpdateStageState,
  UpdateStatus,
} from "../contracts/update";
import { config } from "../lib/config";

const execFileAsync = promisify(execFile);
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const MAIN_REF = "refs/heads/main";
const INSTANCE_NAMES = ["prod", "drill", "dev"] as const;

export type InstanceContext = {
  root: string;
  instance: string;
  dir: string;
  appDir: string;
};

type CheckRecord = {
  checkedAt: number;
  deployedSha: string | null;
  mainSha: string | null;
  error: string | null;
};

export type UpdateActionResult =
  | { ok: true }
  | { ok: false; code: "conflict" | "internal"; message: string };

/**
 * 运行根目录是 `$RT/<实例>/`，库在 `data/sprout.sqlite`。开发进程的 DATABASE_URL
 * 是相对路径或不在这个形状里，没有更新能力。
 */
export function instanceFromDatabaseUrl(databaseUrl: string): InstanceContext | null {
  if (!databaseUrl.startsWith("/")) return null;
  if (basename(databaseUrl) !== "sprout.sqlite") return null;
  const dataDir = dirname(databaseUrl);
  if (basename(dataDir) !== "data") return null;
  const dir = dirname(dataDir);
  const instance = basename(dir);
  if (!INSTANCE_NAMES.includes(instance as (typeof INSTANCE_NAMES)[number])) return null;
  return { root: dirname(dir), instance, dir, appDir: join(dir, "app") };
}

export function instanceContext(): InstanceContext | null {
  return instanceFromDatabaseUrl(config.DATABASE_URL);
}

function updateStateDir(ctx: InstanceContext): string {
  return join(ctx.dir, "state", "update");
}
function checkPath(ctx: InstanceContext): string {
  return join(updateStateDir(ctx), "check.json");
}
function stagePath(ctx: InstanceContext): string {
  return join(updateStateDir(ctx), "stage.json");
}
function lastPath(ctx: InstanceContext): string {
  return join(updateStateDir(ctx), "last.json");
}

function readJsonFile<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeJsonFile(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, path);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function shortSha(sha: string | null | undefined): string | null {
  return sha ? sha.slice(0, 8) : null;
}

async function git(ctx: InstanceContext, args: string[], timeout: number): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", ctx.appDir, ...args], {
    timeout,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    maxBuffer: 1024 * 1024,
  });
  return stdout.trim();
}

async function deployedShaOf(ctx: InstanceContext): Promise<string | null> {
  try {
    const sha = await git(ctx, ["rev-parse", "HEAD"], 5_000);
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

async function remoteMainSha(ctx: InstanceContext): Promise<string | null> {
  const out = await git(ctx, ["ls-remote", "origin", MAIN_REF], 10_000);
  for (const line of out.split("\n")) {
    const [sha, ref] = line.split("\t");
    if (ref === MAIN_REF && /^[0-9a-f]{40}$/.test(sha ?? "")) return sha;
  }
  return null;
}

let inflightCheck: Promise<CheckRecord | null> | null = null;

export async function runCheck(now: () => number = Date.now): Promise<CheckRecord | null> {
  const ctx = instanceContext();
  if (!ctx || !existsSync(join(ctx.appDir, ".git"))) return null;
  if (inflightCheck) return inflightCheck;
  const task = (async (): Promise<CheckRecord> => {
    const deployedSha = await deployedShaOf(ctx);
    let mainSha: string | null = null;
    let error: string | null = null;
    try {
      mainSha = await remoteMainSha(ctx);
      if (!mainSha) error = "远端主干没有返回提交";
    } catch (cause) {
      error = errorMessage(cause);
    }
    const record: CheckRecord = { checkedAt: now(), deployedSha, mainSha, error };
    writeJsonFile(checkPath(ctx), record);
    return record;
  })();
  inflightCheck = task;
  try {
    return await task;
  } catch (error) {
    return { checkedAt: now(), deployedSha: null, mainSha: null, error: errorMessage(error) };
  } finally {
    if (inflightCheck === task) inflightCheck = null;
  }
}

async function listRunningRuns(): Promise<RunningRunSummary[]> {
  try {
    const [{ db }, { agentRun, agentInstance, agentProfile, chat }, { eq }] = await Promise.all([
      import("../db"),
      import("../db/schema"),
      import("drizzle-orm"),
    ]);
    return db
      .select({ id: agentRun.id, title: chat.title, agent: agentProfile.name })
      .from(agentRun)
      .innerJoin(chat, eq(chat.id, agentRun.chatId))
      .innerJoin(agentInstance, eq(agentInstance.id, agentRun.instanceId))
      .innerJoin(agentProfile, eq(agentProfile.id, agentInstance.agentProfileId))
      .where(eq(agentRun.status, "running"))
      .all()
      .map((row: { id: string; title: string | null; agent: string }) => ({
        id: row.id,
        title: row.title?.trim() || row.agent,
        agent: row.agent,
      }));
  } catch {
    return [];
  }
}

export async function updateStatus(now: () => number = Date.now): Promise<UpdateStatus> {
  const ctx = instanceContext();
  if (!ctx || !existsSync(ctx.appDir)) {
    return {
      available: false,
      reason: "当前运行的不是部署实例",
      instance: ctx?.instance ?? null,
      deployedSha: null,
      mainSha: null,
      updateAvailable: false,
      checkedAt: null,
      checkError: null,
      stage: null,
      last: null,
      runningRuns: [],
    };
  }
  const deployedSha = await deployedShaOf(ctx);
  let stored = readJsonFile<CheckRecord>(checkPath(ctx));
  if (!stored) {
    // 第一次没有缓存时同步查一次，页面首次打开就能看到有没有更新。
    stored = await runCheck(now);
  } else if (now() - stored.checkedAt >= CHECK_INTERVAL_MS) {
    void runCheck(now).catch(() => undefined);
  }
  const stage = readJsonFile<UpdateStageState>(stagePath(ctx));
  const last = readJsonFile<UpdateLastState>(lastPath(ctx));
  return {
    available: true,
    reason: null,
    instance: ctx.instance,
    deployedSha: shortSha(deployedSha),
    mainSha: shortSha(stored?.mainSha),
    updateAvailable: Boolean(deployedSha && stored?.mainSha && deployedSha !== stored.mainSha),
    checkedAt: stored?.checkedAt ?? null,
    checkError: stored?.error ?? null,
    stage: stage ?? null,
    last: last ?? null,
    runningRuns: await listRunningRuns(),
  };
}

function deployScript(ctx: InstanceContext, kind: "stage" | "activate"): string {
  return join(ctx.appDir, "scripts", "deploy", `${kind}-update.sh`);
}

/**
 * 更新进程不能挂在应用自己的进程组里：停实例时它会被一起停掉。
 * Linux 交给 user systemd 的临时 unit；其余平台退回独立会话的分离进程。
 */
function dispatchScript(
  ctx: InstanceContext,
  kind: "stage" | "activate",
  args: string[],
  now: () => number = Date.now,
): UpdateActionResult {
  const script = deployScript(ctx, kind);
  if (!existsSync(script))
    return { ok: false, code: "internal", message: `缺少部署脚本：${script}` };
  const nodeBinDir = dirname(process.execPath);
  const env: Record<string, string> = {
    PATH: `${nodeBinDir}:${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`,
    SPROUT_RUNTIME_ROOT: ctx.root,
    [`SPROUT_PORT_${ctx.instance.toUpperCase()}`]: String(config.PORT),
  };
  const bash = existsSync("/bin/bash") ? "/bin/bash" : "/usr/bin/bash";
  if (platform() === "linux") {
    const unit = `sprout-update-${kind}-${ctx.instance}-${now()}`;
    const result = spawnSync(
      "systemd-run",
      [
        "--user",
        "--unit",
        unit,
        "--collect",
        "--quiet",
        `--property=WorkingDirectory=${ctx.dir}`,
        ...Object.entries(env).map(([key, value]) => `--setenv=${key}=${value}`),
        "--",
        bash,
        script,
        ...args,
      ],
      { encoding: "utf8", timeout: 5_000 },
    );
    if (result.status === 0) return { ok: true };
  }
  try {
    const child = spawn(bash, [script, ...args], {
      cwd: ctx.dir,
      detached: true,
      stdio: "ignore",
      env: { ...process.env, ...env },
    });
    child.unref();
    return { ok: true };
  } catch (error) {
    return { ok: false, code: "internal", message: `无法启动更新进程：${errorMessage(error)}` };
  }
}

export async function startDownload(now: () => number = Date.now): Promise<UpdateActionResult> {
  const ctx = instanceContext();
  if (!ctx || !existsSync(ctx.appDir)) {
    return { ok: false, code: "internal", message: "当前运行的不是部署实例" };
  }
  const stage = readJsonFile<UpdateStageState>(stagePath(ctx));
  if (stage?.status === "staging") {
    return { ok: false, code: "conflict", message: "已经有一个下载在进行" };
  }
  const check = await runCheck(now);
  const mainSha = check?.mainSha ?? null;
  if (!mainSha) {
    return { ok: false, code: "conflict", message: check?.error ?? "无法读取远端主干" };
  }
  const deployedSha = await deployedShaOf(ctx);
  if (deployedSha === mainSha) {
    return { ok: false, code: "conflict", message: "当前已是最新版本" };
  }
  writeJsonFile(stagePath(ctx), {
    status: "staging",
    sha: mainSha,
    error: "",
    updatedAt: now(),
    log: join(ctx.dir, "logs", "stage.log"),
  });
  const launched = dispatchScript(ctx, "stage", [ctx.instance, mainSha], now);
  if (!launched.ok) {
    writeJsonFile(stagePath(ctx), {
      status: "failed",
      sha: mainSha,
      error: launched.message,
      updatedAt: now(),
      log: join(ctx.dir, "logs", "stage.log"),
    });
  }
  return launched;
}

export async function startActivate(now: () => number = Date.now): Promise<UpdateActionResult> {
  const ctx = instanceContext();
  if (!ctx || !existsSync(ctx.appDir)) {
    return { ok: false, code: "internal", message: "当前运行的不是部署实例" };
  }
  const stage = readJsonFile<UpdateStageState>(stagePath(ctx));
  if (!stage || stage.status !== "staged") {
    return { ok: false, code: "conflict", message: "没有已下载好的新版本" };
  }
  if (!existsSync(join(ctx.dir, "app.next"))) {
    return { ok: false, code: "conflict", message: "新版本目录不存在，请重新下载" };
  }
  return dispatchScript(ctx, "activate", [ctx.instance], now);
}

let checkTimer: ReturnType<typeof setInterval> | null = null;

export function startUpdateScheduler(now: () => number = Date.now): void {
  const ctx = instanceContext();
  if (!ctx || !existsSync(join(ctx.appDir, ".git")) || checkTimer) return;
  const stored = readJsonFile<CheckRecord>(checkPath(ctx));
  if (!stored || now() - stored.checkedAt >= CHECK_INTERVAL_MS) {
    const initial = setTimeout(() => void runCheck().catch(() => undefined), 3_000);
    initial.unref?.();
  }
  checkTimer = setInterval(() => void runCheck().catch(() => undefined), CHECK_INTERVAL_MS);
  checkTimer.unref?.();
}

export function stopUpdateScheduler(): void {
  if (!checkTimer) return;
  clearInterval(checkTimer);
  checkTimer = null;
}
