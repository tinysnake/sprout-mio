import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "../db";
import {
  agentProfile,
  collabDelivery,
  project,
  projectMember,
  systemCollabWake,
  systemCollabEvent,
} from "../db/schema";

/** 历史回填与首位成员自动任命共用的确定性候选：最早加入的普通 worker，同时间按 id。 */
export function firstEligibleProjectLead(projectId: string): string | null {
  return (
    db
      .select({ id: agentProfile.id })
      .from(projectMember)
      .innerJoin(agentProfile, eq(agentProfile.id, projectMember.agentProfileId))
      .where(and(eq(projectMember.projectId, projectId), eq(agentProfile.purpose, "worker")))
      .orderBy(asc(projectMember.addedAt), asc(agentProfile.id))
      .limit(1)
      .get()?.id ?? null
  );
}

/**
 * Lead 换任后的状态修正：只改尚未被接受的投递与待处理唤醒，不改已写入的消息、
 * 已启动的 run 或历史系统事件。真正的投递由 collab.deliverPendingCollab 继续。
 */
export function onProjectLeadChanged(projectId: string, now: Date): void {
  const current = db
    .select({ leadProfileId: project.leadProfileId })
    .from(project)
    .where(eq(project.id, projectId))
    .get();
  if (!current) return;
  db.update(collabDelivery)
    .set({
      status: current.leadProfileId ? "queued" : "waiting_lead",
      targetProfileId: current.leadProfileId,
      nextAttemptAt: now,
      updatedAt: now,
      lastError: current.leadProfileId ? null : "project_lead_missing",
    })
    .where(
      and(
        eq(collabDelivery.projectId, projectId),
        inArray(collabDelivery.status, ["queued", "waiting_lead"]),
      ),
    )
    .run();
  const openEvents = db
    .select({ id: systemCollabEvent.id })
    .from(systemCollabEvent)
    .where(
      and(
        eq(systemCollabEvent.projectId, projectId),
        inArray(systemCollabEvent.status, ["open", "acknowledged"]),
      ),
    )
    .all()
    .map((row: { id: string }) => row.id);
  if (openEvents.length === 0) return;
  db.update(systemCollabWake)
    .set({
      state: "pending",
      nextAttemptAt: now,
      updatedAt: now,
      lastError: current.leadProfileId ? null : "project_lead_missing",
    })
    .where(
      and(
        eq(systemCollabWake.projectId, projectId),
        inArray(systemCollabWake.eventId, openEvents),
        inArray(systemCollabWake.state, ["pending", "waiting_lead"]),
      ),
    )
    .run();
}
