import { and, asc, eq } from "drizzle-orm";
import { ID_PREFIXES, newId } from "../contracts/ids";
import { db } from "../db";
import { agentProfile } from "../db/schema";

/** 每个账号唯一的固定小助理。model 与 effort 留空，沿用宿主 Pi 默认值。 */
export const DEFAULT_ASSISTANT_NAME = "Lulu";
export const DEFAULT_ASSISTANT_PERSONA = [
  "随和明快，说话简短。",
  "主动接住杂事，把待办和上下文整理清楚。",
  "需要判断的事先问，不替人做决定。",
].join("\n");

function accountAssistantName(ownerId: string): string {
  const names = new Set(
    db
      .select({ name: agentProfile.name })
      .from(agentProfile)
      .where(eq(agentProfile.createdBy, ownerId))
      .all()
      .map((row: { name: string }) => row.name),
  );
  if (!names.has(DEFAULT_ASSISTANT_NAME)) return DEFAULT_ASSISTANT_NAME;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${DEFAULT_ASSISTANT_NAME} · ${suffix}`;
    if (!names.has(candidate)) return candidate;
  }
}

/** 在调用方事务内取得账号唯一的小助理 Profile；没有时创建，已有则跨 Project 复用。 */
export function ensureAccountAssistantProfile(ownerId: string, at: Date): string {
  const existing = db
    .select({ id: agentProfile.id })
    .from(agentProfile)
    .where(and(eq(agentProfile.createdBy, ownerId), eq(agentProfile.purpose, "assistant")))
    .orderBy(asc(agentProfile.createdAt), asc(agentProfile.id))
    .get();
  if (existing) return existing.id;
  const id = newId(ID_PREFIXES.agentProfile);
  db.insert(agentProfile)
    .values({
      id,
      name: accountAssistantName(ownerId),
      purpose: "assistant",
      jobTitle: null,
      description: null,
      persona: DEFAULT_ASSISTANT_PERSONA,
      harness: "pi",
      model: null,
      effort: null,
      chatSideEnabled: true,
      chatSideAssistant: true,
      chatSideModel: null,
      chatSideEffort: null,
      createdBy: ownerId,
      createdAt: at,
      updatedAt: at,
    })
    .run();
  return id;
}
