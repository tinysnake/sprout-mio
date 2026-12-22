import { z } from "zod";
import type { CrewDelegationRail } from "./delegation";
import { appIdPattern, ID_PREFIXES } from "./ids";

export const childSessionsInput = z.strictObject({
  projectId: z.string().min(1),
  chatId: z.string().regex(appIdPattern(ID_PREFIXES.chat)),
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
};

export function emptyDelegationRail(): CrewDelegationRail {
  return { active: [], inactive: [], counts: { active: 0, inactive: 0, needsYou: 0 } };
}
