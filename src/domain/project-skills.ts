import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  installProjectSkillsNpxInput,
  inspectProjectSkillsZipInput,
  npxSkillsSourceSchema,
  type ProjectSkillArchiveInspection,
  type SetProjectGlobalSkillsData,
} from "../contracts/project-skills";
import type { ProjectContext } from "./access";
import { publishProjectChange } from "./change-feed";
import { getProjectProfile } from "./project-config";
import { writeIdentity } from "./identity-write";
import { projectPiProfileDirectory } from "../lib/pi-instance-path";
import { validateSkillMarkdown, type SkillManifest } from "../lib/skill-spec";
import {
  DEFAULT_ZIP_LIMITS,
  readZipEntries,
  ZipArchiveError,
  type ZipLimits,
} from "../lib/zip-archive";
import { db } from "../db";
import { projectProfile } from "../db/schema";

export class ProjectSkillsError extends Error {
  constructor(
    readonly code: "validation_failed" | "conflict" | "not_found" | "internal",
    message: string,
  ) {
    super(message);
    this.name = "ProjectSkillsError";
  }
}

const NPX_SKILLS_TIMEOUT_MS = 5 * 60_000;
const NPX_SKILLS_ARGS_PREFIX = ["--yes", "skills", "add"] as const;
const NPX_SKILLS_ARGS_SUFFIX = [
  "--agent",
  "pi",
  "--skill",
  "*",
  "--copy",
  "--yes",
  "--no-gitignore",
  "--no-config",
  "--quiet",
] as const;

type PlannedFile = { path: string; data: Buffer };
type PlannedSkill = SkillManifest & { files: PlannedFile[] };

const projectLocks = new Map<string, Promise<unknown>>();

async function withProjectLock<T>(projectId: string, operation: () => Promise<T> | T): Promise<T> {
  const previous = projectLocks.get(projectId) ?? Promise.resolve();
  let release: () => void = () => {};
  const current = new Promise<void>((accept) => {
    release = accept;
  });
  const queued = previous.catch(() => {}).then(() => current);
  projectLocks.set(projectId, queued);
  await previous.catch(() => {});
  try {
    return await operation();
  } finally {
    release();
    if (projectLocks.get(projectId) === queued) projectLocks.delete(projectId);
  }
}

function isMetadataPath(path: string): boolean {
  const segments = path.split("/");
  return segments[0] === "__MACOSX" || segments.some((segment) => segment === ".DS_Store");
}

function planSkillsFromFiles(
  originLabel: string,
  records: PlannedFile[],
  limits: ZipLimits,
): PlannedSkill[] {
  const skillFiles = records.filter(
    (record) => record.path === "SKILL.md" || record.path.endsWith("/SKILL.md"),
  );
  if (skillFiles.length === 0) {
    throw new ProjectSkillsError("validation_failed", `${originLabel}内未找到 SKILL.md`);
  }
  const roots = [
    ...new Set(
      skillFiles.map((record) =>
        record.path === "SKILL.md" ? "" : record.path.slice(0, -("SKILL.md".length + 1)),
      ),
    ),
  ].sort((left, right) => left.length - right.length || left.localeCompare(right));
  for (let index = 0; index < roots.length; index += 1) {
    const root = roots[index]!;
    if (root === "") continue;
    for (let later = index + 1; later < roots.length; later += 1) {
      const other = roots[later]!;
      if (other.startsWith(`${root}/`)) {
        throw new ProjectSkillsError(
          "validation_failed",
          `${originLabel}内的技能目录不能嵌套：${other}`,
        );
      }
    }
  }
  if (roots.includes("")) {
    if (roots.length > 1) {
      throw new ProjectSkillsError("validation_failed", `${originLabel}内同时包含根级与子目录技能`);
    }
  }
  for (const record of records) {
    const belongs = roots.some(
      (root) => root === "" || record.path === root || record.path.startsWith(`${root}/`),
    );
    if (!belongs) {
      throw new ProjectSkillsError(
        "validation_failed",
        `${originLabel}包含不属于任何技能的文件：${record.path}`,
      );
    }
  }
  const plans: PlannedSkill[] = [];
  const names = new Set<string>();
  for (const root of roots) {
    const skillFile = records.find((record) =>
      root === "" ? record.path === "SKILL.md" : record.path === `${root}/SKILL.md`,
    );
    if (!skillFile) continue;
    if (skillFile.data.length > 256 * 1024) {
      throw new ProjectSkillsError("validation_failed", `${originLabel}的 SKILL.md 超过 256KB`);
    }
    const fallbackName = root === "" ? undefined : root.split("/").at(-1);
    const checked = validateSkillMarkdown(skillFile.data.toString("utf8"), {
      ...(fallbackName ? { fallbackName } : {}),
    });
    if (!checked.ok) {
      const label = fallbackName ? `${originLabel}/${fallbackName}` : originLabel;
      throw new ProjectSkillsError("validation_failed", `${label} 校验失败：${checked.message}`);
    }
    if (names.has(checked.manifest.name)) {
      throw new ProjectSkillsError(
        "validation_failed",
        `${originLabel}内包含同名技能：${checked.manifest.name}`,
      );
    }
    names.add(checked.manifest.name);
    const files: PlannedFile[] = [];
    let total = 0;
    for (const record of records) {
      if (root !== "" && record.path !== root && !record.path.startsWith(`${root}/`)) continue;
      const relativePath = root === "" ? record.path : record.path.slice(root.length + 1);
      if (
        !relativePath ||
        relativePath.startsWith("/") ||
        relativePath
          .split("/")
          .some((segment) => segment === "" || segment === "." || segment === "..")
      ) {
        throw new ProjectSkillsError("validation_failed", `${originLabel}包含无效文件路径`);
      }
      if (record.data.length > limits.maxEntryBytes) {
        throw new ProjectSkillsError("validation_failed", `${originLabel}内单个文件过大`);
      }
      total += record.data.length;
      if (total > limits.maxUncompressedBytes) {
        throw new ProjectSkillsError("validation_failed", `${originLabel}解压后体积过大`);
      }
      files.push({ path: relativePath, data: record.data });
    }
    if (files.length > limits.maxEntries) {
      throw new ProjectSkillsError("validation_failed", `${originLabel}内文件数量过多`);
    }
    plans.push({ ...checked.manifest, files });
  }
  return plans.sort((left, right) => left.name.localeCompare(right.name));
}

function decodeArchive(archiveBase64: string, limits: ZipLimits): Buffer {
  if (
    archiveBase64.length === 0 ||
    archiveBase64.length > 5_600_000 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(archiveBase64) ||
    archiveBase64.length % 4 !== 0
  ) {
    throw new ProjectSkillsError("validation_failed", "ZIP 文件编码无效");
  }
  const buffer = Buffer.from(archiveBase64, "base64");
  if (buffer.length === 0) throw new ProjectSkillsError("validation_failed", "压缩包为空");
  if (buffer.length > limits.maxArchiveBytes) {
    throw new ProjectSkillsError("validation_failed", "压缩包过大（最多 4MB）");
  }
  return buffer;
}

function planArchiveSkills(archiveBase64: string): PlannedSkill[] {
  let entries;
  try {
    entries = readZipEntries(decodeArchive(archiveBase64, DEFAULT_ZIP_LIMITS), DEFAULT_ZIP_LIMITS);
  } catch (error) {
    if (error instanceof ProjectSkillsError) throw error;
    if (error instanceof ZipArchiveError) {
      throw new ProjectSkillsError("validation_failed", error.message);
    }
    throw error;
  }
  const records = entries
    .filter((entry) => !entry.isDirectory && !isMetadataPath(entry.path))
    .map((entry) => ({ path: entry.path, data: entry.data }));
  return planSkillsFromFiles("压缩包", records, DEFAULT_ZIP_LIMITS);
}

export function setProjectGlobalSkillsEnabled(
  input: SetProjectGlobalSkillsData,
  ctx: ProjectContext,
): boolean {
  return writeIdentity(
    ctx,
    { event: "project_skills.updated", message: "全局技能设置已更新", projectId: input.projectId },
    () => {
      getProjectProfile(input.projectId, ctx);
      const updatedAt = new Date();
      const patch = { globalSkillsEnabled: input.enabled, updatedAt };
      db.insert(projectProfile)
        .values({ projectId: input.projectId, ...patch })
        .onConflictDoUpdate({ target: projectProfile.projectId, set: patch })
        .run();
      return input.enabled;
    },
    {},
  );
}

export function inspectProjectSkillsZip(
  input: { projectId: string; archiveBase64: string },
  ctx: ProjectContext,
): ProjectSkillArchiveInspection {
  const parsed = inspectProjectSkillsZipInput.safeParse(input);
  if (!parsed.success) {
    return {
      valid: false,
      skills: [],
      error: parsed.error.issues[0]?.message ?? "ZIP 输入无效",
    };
  }
  getProjectProfile(parsed.data.projectId, ctx);
  try {
    const plans = planArchiveSkills(parsed.data.archiveBase64);
    return {
      valid: true,
      skills: plans.map((plan) => ({ name: plan.name, description: plan.description })),
    };
  } catch (error) {
    if (error instanceof ProjectSkillsError) {
      return { valid: false, skills: [], error: error.message };
    }
    throw error;
  }
}

function commitPlannedSkills(projectId: string, plans: PlannedSkill[]): void {
  const profileDir = projectPiProfileDirectory(projectId);
  const skillsDir = join(profileDir, "skills");
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  mkdirSync(skillsDir, { recursive: true, mode: 0o700 });
  const staging = join(profileDir, `.skills-staging-${process.pid}-${randomUUID()}`);
  const stagedDir = join(staging, "new");
  const backupDir = join(staging, "backup");
  const moved: { target: string; backup: string | null }[] = [];
  try {
    mkdirSync(stagedDir, { recursive: true, mode: 0o700 });
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    for (const plan of plans) {
      const skillRoot = join(stagedDir, plan.name);
      for (const file of plan.files) {
        const target = resolve(skillRoot, file.path);
        const inside = relative(skillRoot, target);
        if (!inside || inside.startsWith("..") || inside.includes(`..${sep}`)) {
          throw new ProjectSkillsError("validation_failed", `技能 ${plan.name} 包含无效文件路径`);
        }
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, file.data, { mode: 0o644 });
      }
    }
    for (const plan of plans) {
      const target = join(skillsDir, plan.name);
      const backup = existsSync(target) ? join(backupDir, plan.name) : null;
      if (backup) renameSync(target, backup);
      try {
        renameSync(join(stagedDir, plan.name), target);
      } catch (error) {
        if (backup && !existsSync(target)) renameSync(backup, target);
        throw error;
      }
      moved.push({ target, backup });
    }
  } catch (error) {
    for (const item of [...moved].reverse()) {
      try {
        rmSync(item.target, { recursive: true, force: true });
        if (item.backup) renameSync(item.backup, item.target);
      } catch {}
    }
    if (error instanceof ProjectSkillsError) throw error;
    throw new ProjectSkillsError("internal", "技能安装失败，已有技能未改变。");
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export async function installProjectSkillsZip(
  input: { projectId: string; archiveBase64: string },
  ctx: ProjectContext,
): Promise<string[]> {
  const parsed = inspectProjectSkillsZipInput.safeParse(input);
  if (!parsed.success) {
    throw new ProjectSkillsError(
      "validation_failed",
      parsed.error.issues[0]?.message ?? "ZIP 输入无效",
    );
  }
  getProjectProfile(parsed.data.projectId, ctx);
  const plans = planArchiveSkills(parsed.data.archiveBase64);
  return withProjectLock(parsed.data.projectId, () => {
    commitPlannedSkills(parsed.data.projectId, plans);
    publishProjectChange(parsed.data.projectId);
    return plans.map((plan) => plan.name);
  });
}

function collectDirectoryFiles(root: string, limits: ZipLimits): PlannedFile[] {
  const records: PlannedFile[] = [];
  let total = 0;
  const walk = (directory: string, prefix: string, depth: number) => {
    if (depth > 16) {
      throw new ProjectSkillsError("validation_failed", "npx skills 安装结果目录过深");
    }
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const full = join(directory, entry.name);
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (isMetadataPath(path)) continue;
      const stats = lstatSync(full);
      if (stats.isSymbolicLink()) {
        throw new ProjectSkillsError(
          "validation_failed",
          `npx skills 安装结果包含符号链接：${path}`,
        );
      }
      if (stats.isDirectory()) {
        walk(full, path, depth + 1);
        continue;
      }
      if (!stats.isFile()) {
        throw new ProjectSkillsError(
          "validation_failed",
          `npx skills 安装结果包含不支持的文件：${path}`,
        );
      }
      if (stats.size > limits.maxEntryBytes) {
        throw new ProjectSkillsError(
          "validation_failed",
          `npx skills 安装结果单个文件过大：${path}`,
        );
      }
      total += stats.size;
      if (total > limits.maxUncompressedBytes) {
        throw new ProjectSkillsError("validation_failed", "npx skills 安装结果体积过大");
      }
      records.push({ path, data: readFileSync(full) });
      if (records.length > limits.maxEntries) {
        throw new ProjectSkillsError("validation_failed", "npx skills 安装结果文件数量过多");
      }
    }
  };
  walk(root, "", 0);
  return records;
}

function sanitizedNpxEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const allowed = [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "TERM",
    "TMPDIR",
    "TMP",
    "TEMP",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "SystemRoot",
    "ComSpec",
    "PATHEXT",
    "APPDATA",
    "LOCALAPPDATA",
  ];
  for (const key of allowed) {
    if (base[key] !== undefined) env[key] = base[key];
  }
  env.DISABLE_TELEMETRY = "1";
  env.DO_NOT_TRACK = "1";
  env.NO_COLOR = "1";
  env.CI = "1";
  return env;
}

function safeCommandOutput(value: string): string {
  const cleaned = value
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .trim()
    .slice(-600);
  return cleaned.length > 0 ? cleaned : "";
}

async function runNpxSkillsCommand(
  cwd: string,
  source: string,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
  const args = [...NPX_SKILLS_ARGS_PREFIX, source, ...NPX_SKILLS_ARGS_SUFFIX];
  const executable = process.platform === "win32" ? "npx.cmd" : "npx";
  return new Promise((accept, reject) => {
    execFile(
      executable,
      args,
      {
        cwd,
        env: sanitizedNpxEnv(process.env),
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        killSignal: "SIGKILL",
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const failure = error as NodeJS.ErrnoException & {
            killed?: boolean;
            signal?: string | null;
          };
          const detail = safeCommandOutput(stderr || stdout || failure.message);
          if (failure.killed || failure.signal === "SIGKILL") {
            reject(new ProjectSkillsError("validation_failed", "npx skills 安装超时。"));
          } else if (failure.code === "ENOENT") {
            reject(
              new ProjectSkillsError(
                "validation_failed",
                "无法在宿主机上运行 npx，请确认已安装 Node.js 和 npm。",
              ),
            );
          } else {
            reject(
              new ProjectSkillsError(
                "validation_failed",
                detail
                  ? `npx skills 安装失败：${detail}`
                  : "npx skills 安装失败，请检查来源后重试。",
              ),
            );
          }
          return;
        }
        accept({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

export async function installProjectSkillsFromNpx(
  input: { projectId: string; source: string },
  ctx: ProjectContext,
  options: { timeoutMs?: number } = {},
): Promise<string[]> {
  const parsedInput = installProjectSkillsNpxInput.safeParse(input);
  if (!parsedInput.success) {
    throw new ProjectSkillsError(
      "validation_failed",
      parsedInput.error.issues[0]?.message ?? "技能来源无效",
    );
  }
  const source = npxSkillsSourceSchema.parse(parsedInput.data.source);
  getProjectProfile(parsedInput.data.projectId, ctx);
  return withProjectLock(parsedInput.data.projectId, async () => {
    const profileDir = projectPiProfileDirectory(parsedInput.data.projectId);
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const stagingRoot = join(profileDir, `.npx-staging-${process.pid}-${randomUUID()}`);
    mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
    try {
      let output = { stdout: "", stderr: "" };
      try {
        output = await runNpxSkillsCommand(
          stagingRoot,
          source,
          options.timeoutMs ?? NPX_SKILLS_TIMEOUT_MS,
        );
      } catch (error) {
        const detail = safeCommandOutput(`${output.stderr}\n${output.stdout}`);
        if (error instanceof ProjectSkillsError) {
          if (detail && !error.message.includes(detail)) {
            throw new ProjectSkillsError(error.code, `${error.message} ${detail}`.slice(0, 800));
          }
          throw error;
        }
        throw error;
      }
      const generatedRoot = join(stagingRoot, ".agents", "skills");
      if (!existsSync(generatedRoot) || !lstatSync(generatedRoot).isDirectory()) {
        const detail = safeCommandOutput(output.stderr || output.stdout);
        throw new ProjectSkillsError(
          "validation_failed",
          detail
            ? `npx skills 没有生成项目技能目录：${detail}`
            : "npx skills 没有生成项目技能目录，请检查来源。",
        );
      }
      const records = collectDirectoryFiles(generatedRoot, DEFAULT_ZIP_LIMITS);
      const plans = planSkillsFromFiles("npx skills 安装结果", records, DEFAULT_ZIP_LIMITS);
      commitPlannedSkills(parsedInput.data.projectId, plans);
      publishProjectChange(parsedInput.data.projectId);
      return plans.map((plan) => plan.name);
    } finally {
      rmSync(stagingRoot, { recursive: true, force: true });
    }
  });
}

export const __test = {
  planArchiveSkills,
  sanitizedNpxEnv,
};
