import { z } from "zod";
import type { CollabEntryCard } from "./collab";
import type { CrewDelegationRail } from "./delegation";
import { appIdRefPattern, ID_PREFIXES } from "./ids";

export const childSessionsInput = z.strictObject({
  projectId: z.string().min(1),
  chatId: z.string().regex(appIdRefPattern(ID_PREFIXES.chat, ID_PREFIXES.collab)),
});

export type ChildSessionTopicCard = {
  chatId: string;
  title: string;
  updatedAt: string;
  lastActivityAt: string;
  archivedAt: string | null;
  anchorMessageId: string | null;
  anchorPreview: string | null;
};

export type ChildSessionsRail = {
  topics: ChildSessionTopicCard[];
  delegations: CrewDelegationRail;
  collabs: CollabEntryCard[];
};

export function emptyDelegationRail(): CrewDelegationRail {
  return { active: [], inactive: [], counts: { active: 0, inactive: 0, needsYou: 0 } };
}
