import { and, eq, isNull } from "drizzle-orm";
import type { ProjectProfile, UpdateProjectProfileInput } from "../contracts/project-config";
import { db } from "../db";
import { environmentLease, projectEnvironment, projectMachine, projectProfile } from "../db/schema";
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

function toProjectProfile(row: typeof projectProfile.$inferSelect): ProjectProfile {
  return {
    projectId: row.projectId,
    ...(row.gitRemote === null ? {} : { gitRemote: row.gitRemote }),
    defaultBranch: row.defaultBranch,
    ...(row.workDirectory === null ? {} : { workDirectory: row.workDirectory }),
    environmentKind: row.environmentKind,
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
        .select({ kind: projectProfile.environmentKind })
        .from(projectProfile)
        .where(eq(projectProfile.projectId, projectId))
        .get();
      const nextKind = input.environmentKind ?? current?.kind;
      if (current && nextKind && current.kind !== nextKind) {
        const activeLease = db
          .select({ state: environmentLease.state })
          .from(environmentLease)
          .where(eq(environmentLease.projectId, projectId))
          .all()
          .find((lease: { state: string }) => lease.state !== "free");
        if (activeLease) {
          throw new EnvironmentError("lease_conflict", "仍有环境持有租约，不能切换环境类型。");
        }
        db.update(projectEnvironment)
          .set({ activeKind: null, retiredAt: updatedAt, updatedAt })
          .where(
            and(eq(projectEnvironment.projectId, projectId), isNull(projectEnvironment.retiredAt)),
          )
          .run();
      }
      const patch = {
        ...input,
        ...(input.environmentKind
          ? { environmentSettingsJson: JSON.stringify({ kind: input.environmentKind }) }
          : {}),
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
      return toProjectProfile(row);
    },
    hooks,
  );
}
