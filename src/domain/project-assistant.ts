import { eq } from "drizzle-orm";
import { ID_PREFIXES, newId } from "../contracts/ids";
import { db } from "../db";
import { agentProfile } from "../db/schema";

/** 每个 Project 固定的小助理文案。model 与 effort 留空，沿用宿主 Pi 默认值。 */
export const DEFAULT_ASSISTANT_NAME = "Amenda";
export const DEFAULT_ASSISTANT_JOB_TITLE = "全能秘书";
export const DEFAULT_ASSISTANT_PERSONA = [
  "随和明快，说话简短。",
  "主动接住杂事，把待办和上下文整理清楚。",
  "需要判断的事先问，不替人做决定。",
].join("\n");

function availableAssistantName(ownerId: string, projectId: string): string {
  const names = new Set(
    db
      .select({ name: agentProfile.name })
      .from(agentProfile)
      .where(eq(agentProfile.createdBy, ownerId))
      .all()
      .map((row: { name: string }) => row.name),
  );
  if (!names.has(DEFAULT_ASSISTANT_NAME)) return DEFAULT_ASSISTANT_NAME;
  const base = `${DEFAULT_ASSISTANT_NAME} · ${projectId}`;
  if (!names.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base} · ${suffix}`;
    if (!names.has(candidate)) return candidate;
  }
}

/** 在调用方事务内创建 Project 专用小助理 Profile；名字在 owner 名下保持唯一。 */
export function insertProjectAssistantProfile(
  ownerId: string,
  projectId: string,
  at: Date,
): string {
  const id = newId(ID_PREFIXES.agentProfile);
  db.insert(agentProfile)
    .values({
      id,
      name: availableAssistantName(ownerId, projectId),
      purpose: "assistant",
      jobTitle: DEFAULT_ASSISTANT_JOB_TITLE,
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
