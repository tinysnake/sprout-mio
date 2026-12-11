import { eq } from "drizzle-orm";
import type { ProjectProfile, UpdateProjectProfileInput } from "../contracts/project-config";
import { db } from "../db";
import { projectProfile } from "../db/schema";
import { assertProjectAccess } from "./access";
import type { ProjectContext } from "./access";
import {
  ensureContainerEnvironment,
  ensureLocalEnvironment,
  ensureWorktreeEnvironment,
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
      }
      return toProjectProfile(row);
    },
    hooks,
  );
}
