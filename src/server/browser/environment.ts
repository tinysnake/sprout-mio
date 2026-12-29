import { and, eq, isNull } from "drizzle-orm";
import { db } from "../../db";
import { projectEnvironment, projectProfile } from "../../db/schema";
import { localEnvironmentId } from "../../domain/environment";

type BindingSummary = { environmentId: string; kind: string; activeKind: string | null };

/** The Project environment agent browser tools target; the panel resolves the same id. */
export function currentBrowserEnvironmentId(projectId: string): string {
  const bindings: BindingSummary[] = db
    .select({
      environmentId: projectEnvironment.environmentId,
      kind: projectEnvironment.kind,
      activeKind: projectEnvironment.activeKind,
    })
    .from(projectEnvironment)
    .where(and(eq(projectEnvironment.projectId, projectId), isNull(projectEnvironment.retiredAt)))
    .all();
  const preferred =
    db
      .select({ environmentKind: projectProfile.environmentKind })
      .from(projectProfile)
      .where(eq(projectProfile.projectId, projectId))
      .get()?.environmentKind ?? "remote_machine";
  const binding =
    bindings.find((candidate) => candidate.activeKind === preferred) ??
    bindings.find((candidate) => candidate.kind === preferred) ??
    bindings[0];
  return binding?.environmentId ?? localEnvironmentId(projectId);
}
