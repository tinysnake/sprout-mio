import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { and, desc, eq, ne } from "drizzle-orm";
import { z } from "zod";
import {
  classifyProjectExtensionSource,
  projectExtensionPortabilityWarning,
  type AddProjectExtensionData,
  type ListProjectExtensionsData,
  type ProjectExtension,
  type ProjectExtensionList,
  type RemoveProjectExtensionData,
} from "../contracts/project-extension";
import { ID_PREFIXES, newId } from "../contracts/ids";
import { db } from "../db";
import { projectExtension } from "../db/schema";
import { hostPiAgentDir, projectPiProfileDirectory } from "../lib/pi-instance-path";
import { recordDiagnostic } from "../server/diagnostics";
import type { ProjectContext } from "./access";
import { publishProjectChange } from "./change-feed";
import { writeIdentity } from "./identity-write";
import { getProjectProfile } from "./project-config";
import { getProjectRepoState } from "./repository";

export class ProjectExtensionError extends Error {
  constructor(
    readonly code: "validation_failed" | "conflict" | "not_found" | "internal",
    message: string,
  ) {
    super(message);
    this.name = "ProjectExtensionError";
  }
}

const MAX_OUTPUT_CHARS = 16_000;
const PROGRESS_INTERVAL_MS = 150;
const INSTALL_TIMEOUT_MS = 30 * 60_000;

type ProjectExtensionRow = typeof projectExtension.$inferSelect;

const resolvedSchema = z.object({ extensions: z.array(z.string()), skills: z.array(z.string()) });
const matchSchema = z.object({ matches: z.array(z.string()) });
const unconfirmedSchema = z.object({ unconfirmedSources: z.array(z.string()) });

const FAILED_JOB_TTL_MS = 10 * 60_000;
const transientJobs = new Map<string, ProjectExtensionRow>();

function pruneTransientJobs(now: () => number = Date.now): void {
  const current = now();
  for (const [id, job] of transientJobs) {
    if (
      job.status === "failed" &&
      job.finishedAt &&
      job.finishedAt.getTime() + FAILED_JOB_TTL_MS < current
    ) {
      transientJobs.delete(id);
    }
  }
}

export function confirmedProjectExtensionSources(projectId: string): string[] {
  return db
    .select({ source: projectExtension.source })
    .from(projectExtension)
    .where(and(eq(projectExtension.projectId, projectId), eq(projectExtension.status, "installed")))
    .all()
    .map((row: { source: string }) => row.source);
}

function toProjectExtension(row: ProjectExtensionRow): ProjectExtension {
  return {
    id: row.id,
    projectId: row.projectId,
    source: row.source,
    sourceKind: classifyProjectExtensionSource(row.source),
    status: row.status,
    message: row.message,
    output: row.output,
    startedAt: row.startedAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}

export function listProjectExtensions(
  input: ListProjectExtensionsData,
  ctx: ProjectContext,
): ProjectExtensionList {
  pruneTransientJobs();
  const profile = getProjectProfile(input.projectId, ctx);
  const requestedJobs = new Set(input.transientJobIds ?? []);
  const merged = new Map<string, ProjectExtensionRow>();
  for (const job of transientJobs.values()) {
    if (
      job.projectId === input.projectId &&
      requestedJobs.has(job.id) &&
      job.status !== "installed"
    ) {
      merged.set(job.id, job);
    }
  }
  const rows = db
    .select()
    .from(projectExtension)
    .where(
      and(
        eq(projectExtension.projectId, input.projectId),
        eq(projectExtension.status, "installed"),
      ),
    )
    .orderBy(desc(projectExtension.startedAt), desc(projectExtension.id))
    .all();
  for (const row of rows) merged.set(row.id, row);
  const items = [...merged.values()]
    .sort(
      (left, right) =>
        right.startedAt.getTime() - left.startedAt.getTime() || right.id.localeCompare(left.id),
    )
    .map(toProjectExtension);
  return {
    projectId: input.projectId,
    environmentKind: profile.environmentKind,
    items,
  };
}

export async function addProjectExtension(
  input: AddProjectExtensionData,
  ctx: ProjectContext,
): Promise<ProjectExtension> {
  const profile = getProjectProfile(input.projectId, ctx);
  const sourceKind = classifyProjectExtensionSource(input.source);
  if (sourceKind === "local" && input.confirmedLocalExtension !== true) {
    throw new ProjectExtensionError(
      "validation_failed",
      projectExtensionPortabilityWarning(input.source, profile.environmentKind) ??
        "安装本地扩展前需要确认。",
    );
  }

  const profileDir = projectPiProfileDirectory(input.projectId);
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const source =
    sourceKind === "local"
      ? normalizeLocalExtensionSource(input.source, installCwd(input.projectId, profile, ctx))
      : input.source;
  const installedSources = confirmedProjectExtensionSources(input.projectId);
  if (installedSources.length > 0) {
    let matches: string[];
    try {
      matches = (
        await runExtensionHelper(
          {
            action: "match",
            agentDir: profileDir,
            hostAgentDir: hostPiAgentDir(),
            sources: installedSources,
            candidate: source,
          },
          matchSchema,
        )
      ).matches;
    } catch {
      throw new ProjectExtensionError("internal", "无法检查已安装扩展，请稍后重试。");
    }
    if (matches.length > 0) {
      throw new ProjectExtensionError("conflict", "该扩展已安装。");
    }
  }

  const now = new Date();
  const row = writeIdentity(
    ctx,
    {
      event: "project_extension.install_started",
      message: "开始安装 Project 扩展",
      projectId: input.projectId,
    },
    () => {
      if (activeRemovals.has(input.projectId)) {
        throw new ProjectExtensionError("conflict", "该 Project 正在移除扩展，请稍候。");
      }
      pruneTransientJobs(() => now.getTime());
      const existing = db
        .select()
        .from(projectExtension)
        .where(
          and(
            eq(projectExtension.projectId, input.projectId),
            eq(projectExtension.source, source),
            eq(projectExtension.status, "installed"),
          ),
        )
        .get();
      if (existing) {
        throw new ProjectExtensionError("conflict", "该扩展已安装。");
      }
      let previousFailedId: string | undefined;
      for (const job of transientJobs.values()) {
        if (job.projectId !== input.projectId) continue;
        if (job.status === "installing") {
          if (job.source === source) {
            throw new ProjectExtensionError("conflict", "该扩展正在安装，请稍候。");
          }
          throw new ProjectExtensionError(
            "conflict",
            "该 Project 已有扩展正在安装，请等待完成后再添加。",
          );
        }
        if (job.status === "failed") {
          if (job.source === source) previousFailedId = job.id;
          transientJobs.delete(job.id);
        }
      }
      db.delete(projectExtension)
        .where(
          and(
            eq(projectExtension.projectId, input.projectId),
            eq(projectExtension.source, source),
            ne(projectExtension.status, "installed"),
          ),
        )
        .run();
      return {
        id: previousFailedId ?? newId(ID_PREFIXES.projectExtension),
        projectId: input.projectId,
        source,
        status: "installing",
        message: "开始安装…",
        output: "",
        startedAt: now,
        updatedAt: now,
        finishedAt: null,
      } satisfies ProjectExtensionRow;
    },
    {},
  );
  transientJobs.set(row.id, row);
  void installProjectExtension(row, profile, ctx);
  return toProjectExtension(row);
}

type InstallProfile = ReturnType<typeof getProjectProfile>;

const activeInstalls = new Map<string, ChildProcess>();
const activeRemovals = new Set<string>();

function installCwd(projectId: string, profile: InstallProfile, ctx: ProjectContext): string {
  const profileDir = projectPiProfileDirectory(projectId);
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  try {
    const workspace = getProjectRepoState(projectId, ctx).workspacePath;
    if (workspace && existsSync(workspace)) return workspace;
    if (workspace && !profile.workDirectory) {
      mkdirSync(workspace, { recursive: true, mode: 0o700 });
      return workspace;
    }
  } catch {}
  return profileDir;
}

function normalizeLocalExtensionSource(source: string, cwd: string): string {
  let normalized = source.trim();
  if (normalized === "~") normalized = homedir();
  else if (normalized.startsWith("~/")) normalized = join(homedir(), normalized.slice(2));
  if (normalized.startsWith("file://")) {
    try {
      normalized = fileURLToPath(normalized);
    } catch {}
  }
  return isAbsolute(normalized) ? resolve(normalized) : resolve(cwd, normalized);
}

const ANSI_PATTERN = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, "g");

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

function cleanLine(text: string): string {
  return stripAnsi(text).trim().slice(0, 300);
}

function appendOutput(current: string, chunk: string): string {
  const next = current + stripAnsi(chunk);
  return next.length > MAX_OUTPUT_CHARS ? next.slice(-MAX_OUTPUT_CHARS) : next;
}

function updateProgress(row: ProjectExtensionRow, message: string, output: string): void {
  if (transientJobs.get(row.id) !== row || row.status !== "installing") return;
  row.message = message;
  row.output = output;
  row.updatedAt = new Date();
  publishProjectChange(row.projectId);
}

async function runExtensionHelper<T>(
  input: Record<string, unknown>,
  schema: z.ZodType<T>,
  timeout = 10_000,
): Promise<T> {
  return new Promise<T>((accept, reject) => {
    const child = execFile(
      process.execPath,
      [resolve("scripts/pi-project-extension-paths.mjs")],
      { timeout, maxBuffer: 8 * 1024 * 1024, killSignal: "SIGKILL" },
      (error, stdout) => {
        if (error)
          return reject(new Error("project_extension_catalog_unavailable", { cause: error }));
        try {
          accept(schema.parse(JSON.parse(stdout)));
        } catch (cause) {
          reject(new Error("project_extension_catalog_unavailable", { cause }));
        }
      },
    );
    child.stdin?.end(JSON.stringify(input) + "\n");
  });
}

async function removePiPackage(profileDir: string, cwd: string, source: string): Promise<void> {
  const executable = join(hostPiAgentDir(), "bin", "pi");
  if (!existsSync(executable)) {
    throw new ProjectExtensionError("internal", "无法删除：找不到宿主的 Pi 命令。");
  }
  await new Promise<void>((accept, reject) => {
    execFile(
      executable,
      ["--agent-dir", profileDir, "remove", "--no-approve", source],
      {
        cwd,
        env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
        timeout: 60_000,
        maxBuffer: 1024 * 1024,
        killSignal: "SIGKILL",
      },
      (error, _stdout, stderr) => {
        if (error) {
          const detail = cleanLine(stderr || error.message);
          reject(
            new ProjectExtensionError(
              "internal",
              detail ? `无法从 Pi profile 移除扩展：${detail}` : "无法从 Pi profile 移除扩展。",
            ),
          );
          return;
        }
        accept();
      },
    );
  });
}

async function installProjectExtension(
  row: ProjectExtensionRow,
  profile: InstallProfile,
  ctx: ProjectContext,
): Promise<void> {
  const requestId = ctx.requestId;
  let settled = false;
  let output = "";
  let latestLine = "正在安装…";
  let lineBuffer = "";
  let dirty = true;
  let child: ChildProcess | undefined;
  let progressTimer: NodeJS.Timeout | undefined;
  let timeoutTimer: NodeJS.Timeout | undefined;
  let killTimer: NodeJS.Timeout | undefined;

  const settleFailed = (message: string, data?: Record<string, unknown>) => {
    const now = new Date();
    row.status = "failed";
    row.message = message;
    row.output = output;
    row.updatedAt = now;
    row.finishedAt = now;
    transientJobs.set(row.id, row);
    publishProjectChange(row.projectId);
    recordDiagnostic({
      level: "error",
      event: "project_extension.install_failed",
      requestId,
      message: "Project 扩展安装失败",
      projectId: row.projectId,
      data: {
        extensionId: row.id,
        sourceKind: classifyProjectExtensionSource(row.source),
        ...data,
      },
    });
  };

  const finishInstalled = async (message: string) => {
    const now = new Date();
    const installed: ProjectExtensionRow = {
      ...row,
      status: "installed",
      message,
      output,
      updatedAt: now,
      finishedAt: now,
    };
    try {
      db.transaction(() => {
        db.delete(projectExtension)
          .where(
            and(
              eq(projectExtension.projectId, row.projectId),
              eq(projectExtension.source, row.source),
              ne(projectExtension.status, "installed"),
            ),
          )
          .run();
        db.insert(projectExtension).values(installed).run();
      });
    } catch {
      updateProgress(row, "安装完成，但保存扩展记录失败，正在回滚…", output);
      let rollbackError: string | undefined;
      try {
        const profileDir = projectPiProfileDirectory(row.projectId);
        const cwd = installCwd(row.projectId, profile, ctx);
        await removePiPackage(profileDir, cwd, row.source);
      } catch (error) {
        rollbackError = error instanceof Error ? error.message : "未知错误";
      }
      settleFailed(
        rollbackError
          ? `保存扩展记录失败，且无法自动回滚：${rollbackError}。该扩展未登记，不会加载。`
          : "保存扩展记录失败，已回滚安装，请重试。",
        { reason: "persist_failed", rolledBack: !rollbackError },
      );
      return;
    }
    if (transientJobs.get(row.id) === row) transientJobs.delete(row.id);
    publishProjectChange(row.projectId);
    recordDiagnostic({
      level: "info",
      event: "project_extension.install_installed",
      requestId,
      message: "Project 扩展安装完成",
      projectId: row.projectId,
      data: { extensionId: row.id, sourceKind: classifyProjectExtensionSource(row.source) },
    });
  };

  const finish = (status: "installed" | "failed", message: string) => {
    if (settled) return;
    settled = true;
    if (progressTimer) clearInterval(progressTimer);
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (killTimer) clearTimeout(killTimer);
    activeInstalls.delete(row.id);
    if (status === "installed") {
      void finishInstalled(message);
      return;
    }
    settleFailed(message);
  };

  const flushProgress = () => {
    if (settled || !dirty) return;
    dirty = false;
    updateProgress(row, latestLine, output);
  };

  try {
    const profileDir = projectPiProfileDirectory(row.projectId);
    const cwd = installCwd(row.projectId, profile, ctx);
    const executable = join(hostPiAgentDir(), "bin", "pi");
    if (!existsSync(executable)) {
      finish("failed", "无法安装：找不到宿主的 Pi 命令。");
      return;
    }
    try {
      const confirmed = confirmedProjectExtensionSources(row.projectId);
      const unconfirmed = (
        await runExtensionHelper(
          {
            action: "unconfirmed",
            agentDir: profileDir,
            hostAgentDir: hostPiAgentDir(),
            confirmedSources: confirmed,
          },
          unconfirmedSchema,
        )
      ).unconfirmedSources;
      for (const source of unconfirmed) {
        if (settled) return;
        updateProgress(row, `正在清理未确认的扩展 ${source}…`, output);
        try {
          await removePiPackage(profileDir, cwd, source);
        } catch (error) {
          recordDiagnostic({
            level: "warn",
            event: "project_extension.cleanup_unconfirmed_failed",
            requestId,
            message: "清理未确认的 Project 扩展失败",
            projectId: row.projectId,
            data: {
              source,
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
      }
    } catch (error) {
      recordDiagnostic({
        level: "warn",
        event: "project_extension.cleanup_unconfirmed_failed",
        requestId,
        message: "检查未确认的 Project 扩展失败",
        projectId: row.projectId,
        data: { error: error instanceof Error ? error.message : String(error) },
      });
    }

    child = spawn(executable, ["--agent-dir", profileDir, "install", "--no-approve", row.source], {
      cwd,
      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeInstalls.set(row.id, child);

    const consume = (chunk: string) => {
      dirty = true;
      output = appendOutput(output, chunk);
      lineBuffer += stripAnsi(chunk);
      const parts = lineBuffer.split(/\r\n|\r|\n/);
      lineBuffer = parts.pop() ?? "";
      for (const part of parts) {
        const line = cleanLine(part);
        if (line) latestLine = line;
      }
      const pending = cleanLine(lineBuffer);
      if (pending) latestLine = pending;
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", consume);
    child.stderr?.on("data", consume);
    progressTimer = setInterval(flushProgress, PROGRESS_INTERVAL_MS);
    progressTimer.unref?.();
    timeoutTimer = setTimeout(() => {
      latestLine = "安装超时，已中止。";
      dirty = true;
      child?.kill("SIGTERM");
      killTimer = setTimeout(() => child?.kill("SIGKILL"), 5000);
      killTimer.unref?.();
    }, INSTALL_TIMEOUT_MS);
    timeoutTimer.unref?.();

    child.on("error", (error) => {
      const suffix = cleanLine(lineBuffer);
      if (suffix) latestLine = suffix;
      finish("failed", `无法启动安装：${error.message}`);
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      if (code === 0) {
        finish("installed", "安装完成");
        return;
      }
      const reason =
        timeoutTimer && latestLine === "安装超时，已中止。"
          ? latestLine
          : signal
            ? `进程被信号 ${signal} 中断`
            : `退出码 ${code ?? "未知"}`;
      const detail = latestLine && latestLine !== "正在安装…" ? `：${latestLine}` : `（${reason}）`;
      finish("failed", `安装失败${detail}`);
    });
  } catch (error) {
    finish("failed", `无法启动安装：${error instanceof Error ? error.message : "未知错误"}`);
  }
}

export async function removeProjectExtension(
  input: RemoveProjectExtensionData,
  ctx: ProjectContext,
): Promise<ProjectExtension> {
  const profile = getProjectProfile(input.projectId, ctx);
  if (activeRemovals.has(input.projectId)) {
    throw new ProjectExtensionError("conflict", "该 Project 正在移除扩展，请稍候。");
  }
  const row = db
    .select()
    .from(projectExtension)
    .where(and(eq(projectExtension.id, input.id), eq(projectExtension.projectId, input.projectId)))
    .get();
  if (!row) throw new ProjectExtensionError("not_found", "扩展不存在。");
  if (row.status === "installing") {
    throw new ProjectExtensionError("conflict", "扩展正在安装，暂时不能删除。");
  }
  if (row.status !== "installed") {
    throw new ProjectExtensionError("validation_failed", "只有已安装的扩展可以删除。");
  }
  let active = false;
  for (const job of transientJobs.values()) {
    if (job.projectId === input.projectId && job.status === "installing") {
      active = true;
      break;
    }
  }
  if (active) {
    throw new ProjectExtensionError("conflict", "该 Project 有扩展正在安装，请等待完成后再删除。");
  }
  activeRemovals.add(input.projectId);
  try {
    const profileDir = projectPiProfileDirectory(input.projectId);
    const cwd = installCwd(input.projectId, profile, ctx);
    await removePiPackage(profileDir, cwd, row.source);
    return writeIdentity(
      ctx,
      {
        event: "project_extension.removed",
        message: "Project 扩展已移除",
        projectId: input.projectId,
      },
      () => {
        const removed = db
          .select()
          .from(projectExtension)
          .where(
            and(
              eq(projectExtension.id, input.id),
              eq(projectExtension.projectId, input.projectId),
              eq(projectExtension.status, "installed"),
            ),
          )
          .get();
        if (!removed) {
          throw new ProjectExtensionError("conflict", "扩展状态已变化，请刷新后重试。");
        }
        db.delete(projectExtension).where(eq(projectExtension.id, input.id)).run();
        return toProjectExtension(removed);
      },
      { afterWrite: () => publishProjectChange(input.projectId) },
    );
  } finally {
    activeRemovals.delete(input.projectId);
  }
}

export function stopActiveProjectExtensionInstalls(): void {
  for (const child of activeInstalls.values()) {
    try {
      child.kill("SIGTERM");
    } catch {}
  }
}

export function discardIncompleteProjectExtensions(): number {
  const rows = db
    .select({ projectId: projectExtension.projectId })
    .from(projectExtension)
    .where(ne(projectExtension.status, "installed"))
    .all();
  if (rows.length === 0) return 0;
  db.delete(projectExtension).where(ne(projectExtension.status, "installed")).run();
  for (const projectId of new Set<string>(
    rows.map((row: { projectId: string }) => row.projectId),
  )) {
    publishProjectChange(projectId);
  }
  return rows.length;
}

type ResolvedProjectExtensionResources = { extensions: string[]; skills: string[] };
const resolutionCache = new Map<
  string,
  { stamp: string; sourcesKey: string; resources: ResolvedProjectExtensionResources }
>();

function settingsStamp(path: string): string | undefined {
  try {
    const stat = statSync(path, { bigint: true });
    return `${stat.size}:${stat.mtimeNs}`;
  } catch {
    return undefined;
  }
}

async function resolveProjectExtensionResources(
  projectId: string,
  hostAgentDir: string,
): Promise<ResolvedProjectExtensionResources> {
  const confirmedSources = confirmedProjectExtensionSources(projectId);
  if (confirmedSources.length === 0) {
    resolutionCache.delete(projectId);
    return { extensions: [], skills: [] };
  }
  const profileDir = projectPiProfileDirectory(projectId);
  const settingsPath = join(profileDir, "settings.json");
  const stamp = settingsStamp(settingsPath);
  if (!stamp) {
    resolutionCache.delete(projectId);
    return { extensions: [], skills: [] };
  }
  const sourcesKey = [...confirmedSources].sort().join("\u0000");
  const cached = resolutionCache.get(projectId);
  if (cached?.stamp === stamp && cached.sourcesKey === sourcesKey) return cached.resources;

  const resources = await runExtensionHelper(
    {
      action: "resolve",
      agentDir: profileDir,
      hostAgentDir,
      confirmedSources,
    },
    resolvedSchema,
  );
  resolutionCache.set(projectId, { stamp, sourcesKey, resources });
  return resources;
}

export async function resolveProjectExtensionPaths(
  projectId: string,
  hostAgentDir: string = hostPiAgentDir(),
): Promise<string[]> {
  return (await resolveProjectExtensionResources(projectId, hostAgentDir)).extensions;
}

export async function resolveProjectExtensionSkillPaths(
  projectId: string,
  hostAgentDir: string = hostPiAgentDir(),
): Promise<string[]> {
  return (await resolveProjectExtensionResources(projectId, hostAgentDir)).skills;
}
