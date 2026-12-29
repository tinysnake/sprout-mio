import { and, eq, inArray, isNull } from "drizzle-orm";
import type { EnvironmentKind } from "../contracts/environment";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { config } from "../lib/config";
import type { ProjectProfile, UpdateProjectProfileInput } from "../contracts/project-config";
import { db } from "../db";
import {
  environmentBoundary,
  environmentLease,
  environmentResource,
  projectEnvironment,
  projectMachine,
  projectProfile,
  repoCheckout,
} from "../db/schema";
import { assertProjectAccess } from "./access";
import type { ProjectContext } from "./access";
import {
  ensureContainerEnvironment,
  ensureLocalEnvironment,
  ensureRemoteEnvironment,
  ensureWorktreeEnvironment,
  EnvironmentError,
  remoteEnvironmentId,
} from "./environment";
import { writeIdentity } from "./identity-write";
import type { IdentityWriteHooks } from "./identity-write";
import { initializeProjectDirectory, inspectProjectSource } from "./project-source";

export function previewProjectSource(
  projectId: string,
  source: string,
  kind: EnvironmentKind,
  ctx: ProjectContext,
) {
  assertProjectAccess(ctx, projectId);
  return inspectProjectSource(projectId, source, kind);
}

/** 托管根内的目录存成相对路径；宿主机其它目录原样存绝对路径。 */
function storedWorkDirectory(path: string): string {
  const root = resolve(config.SPROUT_REPO_DIR);
  const name = relative(root, path);
  if (!name || name === ".." || name.startsWith(`..${sep}`) || isAbsolute(name)) return path;
  return name;
}

function isHostBoundWorkDirectory(workDirectory: string | undefined): boolean {
  return workDirectory !== undefined && isAbsolute(workDirectory);
}

function readEnvironmentSettings(value: string | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function settingsImage(settings: Record<string, unknown>): string | undefined {
  return typeof settings.image === "string" && settings.image.trim().length > 0
    ? settings.image.trim()
    : undefined;
}

function toProjectProfile(row: typeof projectProfile.$inferSelect): ProjectProfile {
  const image = settingsImage(readEnvironmentSettings(row.environmentSettingsJson));
  return {
    projectId: row.projectId,
    ...(row.gitRemote === null ? {} : { gitRemote: row.gitRemote }),
    defaultBranch: row.defaultBranch,
    ...(row.workDirectory === null ? {} : { workDirectory: row.workDirectory }),
    globalSkillsEnabled: row.globalSkillsEnabled,
    browserEnabled: row.browserEnabled,
    environmentKind: row.environmentKind,
    ...(image ? { containerImage: image } : {}),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function getProjectProfile(projectId: string, ctx: ProjectContext): ProjectProfile {
  const project = assertProjectAccess(ctx, projectId);
  const row = db.select().from(projectProfile).where(eq(projectProfile.projectId, projectId)).get();
  return row
    ? toProjectProfile(row)
    : {
        projectId,
        defaultBranch: "main",
        globalSkillsEnabled: false,
        browserEnabled: true,
        environmentKind: "remote_machine",
        updatedAt: project.updatedAt,
      };
}

export function updateProjectProfile(
  projectId: string,
  input: UpdateProjectProfileInput,
  ctx: ProjectContext,
  hooks: IdentityWriteHooks = {},
): ProjectProfile {
  return writeIdentity(
    ctx,
    { event: "project_profile.updated", message: "Project 配置已更新", projectId },
    () => {
      assertProjectAccess(ctx, projectId);
      const updatedAt = new Date();
      const current = db
        .select({
          kind: projectProfile.environmentKind,
          settingsJson: projectProfile.environmentSettingsJson,
          gitRemote: projectProfile.gitRemote,
          workDirectory: projectProfile.workDirectory,
          defaultBranch: projectProfile.defaultBranch,
          revision: projectProfile.environmentRevision,
          browserEnabled: projectProfile.browserEnabled,
        })
        .from(projectProfile)
        .where(eq(projectProfile.projectId, projectId))
        .get();
      const nextKind = input.environmentKind ?? current?.kind ?? "remote_machine";
      const { source, initializeGit, containerImage, browserEnabled, ...profileFields } = input;
      const selection =
        source === undefined ? undefined : inspectProjectSource(projectId, source, nextKind);
      if (selection?.kind === "needs_remote") {
        throw new EnvironmentError("validation_failed", "此执行环境需要 Git URL。");
      }
      if (selection?.kind === "needs_init" && !initializeGit) {
        throw new EnvironmentError("validation_failed", "请先确认初始化本地 Git 仓库。");
      }
      const nextGitRemote = selection
        ? selection.kind === "remote"
          ? selection.url
          : null
        : input.gitRemote === undefined
          ? current?.gitRemote
          : input.gitRemote;
      const nextWorkDirectory = selection
        ? selection.kind !== "remote" && source && selection.path
          ? storedWorkDirectory(selection.path)
          : null
        : input.workDirectory === undefined
          ? current?.workDirectory
          : input.workDirectory;
      if (
        (nextKind === "container" || nextKind === "remote_machine") &&
        isHostBoundWorkDirectory(nextWorkDirectory ?? undefined)
      ) {
        throw new EnvironmentError(
          "validation_failed",
          "此执行环境需要 Git URL，不能绑定宿主机文件夹。",
        );
      }
      if (
        !selection &&
        nextKind === "worktree" &&
        !nextGitRemote &&
        !nextWorkDirectory &&
        current?.kind !== "worktree"
      ) {
        throw new EnvironmentError(
          "validation_failed",
          "使用 worktree 前必须配置 Git remote 或工作目录。",
        );
      }
      const kindChanged = (current?.kind ?? "remote_machine") !== nextKind;
      const sourceChanged =
        (current?.gitRemote ?? null) !== (nextGitRemote ?? null) ||
        (current?.workDirectory ?? null) !== (nextWorkDirectory ?? null);
      const remoteBranchChanged =
        nextGitRemote &&
        input.defaultBranch !== undefined &&
        (current?.defaultBranch ?? "main") !== input.defaultBranch;
      if (kindChanged || sourceChanged || remoteBranchChanged || selection?.kind === "needs_init") {
        const activeLease = db
          .select({ state: environmentLease.state })
          .from(environmentLease)
          .where(eq(environmentLease.projectId, projectId))
          .all()
          .find((lease: { state: string }) => lease.state !== "free");
        if (activeLease) {
          throw new EnvironmentError(
            "lease_conflict",
            "仍有环境持有租约，不能切换执行环境或项目来源。",
          );
        }
      }
      if (kindChanged) {
        db.update(projectEnvironment)
          .set({ activeKind: null, retiredAt: updatedAt, updatedAt })
          .where(
            and(eq(projectEnvironment.projectId, projectId), isNull(projectEnvironment.retiredAt)),
          )
          .run();
      }
      if (sourceChanged || remoteBranchChanged) {
        db.update(repoCheckout)
          .set({ status: "preparing", updatedAt })
          .where(eq(repoCheckout.projectId, projectId))
          .run();
        const targets = db
          .select({ id: projectEnvironment.environmentId })
          .from(projectEnvironment)
          .where(
            and(
              eq(projectEnvironment.projectId, projectId),
              eq(projectEnvironment.kind, "localmachine"),
            ),
          )
          .all();
        for (const { id } of targets) {
          db.delete(environmentBoundary).where(eq(environmentBoundary.environmentId, id)).run();
          db.update(environmentResource)
            .set({ state: "lost", changedAt: updatedAt })
            .where(
              and(
                eq(environmentResource.environmentId, id),
                inArray(environmentResource.state, ["ready", "retained", "creating"]),
              ),
            )
            .run();
        }
      }
      const currentSettings = readEnvironmentSettings(current?.settingsJson);
      const nextImage =
        containerImage === undefined
          ? settingsImage(currentSettings)
          : containerImage?.trim() || undefined;
      const nextSettings: Record<string, unknown> = { ...currentSettings, kind: nextKind };
      if (nextImage) nextSettings.image = nextImage;
      else delete nextSettings.image;
      const patch = {
        ...profileFields,
        ...(browserEnabled === undefined
          ? {}
          : { browserEnabled: browserEnabled ?? current?.browserEnabled ?? true }),
        ...(selection
          ? { gitRemote: nextGitRemote ?? null, workDirectory: nextWorkDirectory ?? null }
          : {}),
        environmentKind: nextKind,
        environmentSettingsJson: JSON.stringify(nextSettings),
        environmentRevision: (current?.revision ?? 1) + (selection && sourceChanged ? 1 : 0),
        updatedAt,
      };
      const row = db
        .insert(projectProfile)
        .values({ projectId, ...patch })
        .onConflictDoUpdate({ target: projectProfile.projectId, set: patch })
        .returning()
        .get();
      // 切到 localmachine / worktree / container 就建出首个 target；只建身份行，
      // root / 容器与 resource 留给 acquire。
      if (row.environmentKind === "localmachine") {
        ensureLocalEnvironment({ projectId, now: updatedAt });
      } else if (row.environmentKind === "worktree") {
        ensureWorktreeEnvironment({ projectId, now: updatedAt });
      } else if (row.environmentKind === "container") {
        ensureContainerEnvironment({ projectId, now: updatedAt });
      } else if (row.environmentKind === "remote_machine") {
        const machines = db
          .select({ machineId: projectMachine.machineId, description: projectMachine.description })
          .from(projectMachine)
          .where(eq(projectMachine.projectId, projectId))
          .all();
        for (const machine of machines) {
          ensureRemoteEnvironment({
            projectId,
            machineId: machine.machineId,
            createdBy: ctx.userId,
            description: machine.description,
            now: updatedAt,
          });
          db.update(projectEnvironment)
            .set({ activeKind: "remote_machine", retiredAt: null, updatedAt })
            .where(
              and(
                eq(projectEnvironment.projectId, projectId),
                eq(
                  projectEnvironment.environmentId,
                  remoteEnvironmentId(projectId, machine.machineId),
                ),
              ),
            )
            .run();
        }
      }
      if (selection?.kind === "needs_init") {
        initializeProjectDirectory(selection.path, !source);
      }
      return toProjectProfile(row);
    },
    hooks,
  );
}
