import { and, eq } from "drizzle-orm";
import type { Chat, ChatMemberInput } from "../../src/contracts/chat";
import { newId, ID_PREFIXES } from "../../src/contracts/ids";
import { db } from "../../src/db";
import { chat, chatMember, crewControl, project } from "../../src/db/schema";
import type { ChatActor } from "../../src/domain/chat-actor";
import { getChat, initializeCrewLead, readCrewLeadId, setCrewLead } from "../../src/domain/chat";

type LegacyCrewInput = {
  projectId: string;
  title?: string | null;
  members: ChatMemberInput[];
  initialOwner?: { kind: "human" | "agent"; id: string };
};

export function createCrewChat(projectId: string, input: LegacyCrewInput, actor: ChatActor): Chat {
  const owner = db
    .select({ createdBy: project.createdBy })
    .from(project)
    .where(eq(project.id, projectId))
    .get();
  if (!owner) throw new Error("Project 不存在");
  const now = new Date();
  const chatId = newId(ID_PREFIXES.chat);
  db.insert(chat)
    .values({
      id: chatId,
      projectId,
      kind: "crew",
      title: input.title ?? null,
      ownerKind: "human",
      ownerId: owner.createdBy,
      createdBy: actor.ctx.userId,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  db.insert(crewControl).values({ chatId, mode: "active", updatedAt: now }).run();
  const agents = input.members.filter((member) => member.kind === "agent");
  for (const member of input.members) {
    db.insert(chatMember)
      .values({ chatId, memberKind: member.kind, memberId: member.id })
      .onConflictDoNothing()
      .run();
  }
  const lead =
    input.initialOwner?.kind === "agent" ? input.initialOwner.id : (agents[0]?.id ?? undefined);
  if (lead && readCrewLeadId(chatId) === undefined) initializeCrewLead(chatId, lead);
  if (input.title !== undefined)
    db.update(chat).set({ title: input.title }).where(eq(chat.id, chatId)).run();
  return getChat(chatId, actor.ctx);
}

export function setChatOwnerCompat(
  chatId: string,
  owner: { kind: "human" | "agent"; id: string },
  expectedRevision: number,
  actor: ChatActor,
): Chat {
  if (owner.kind === "agent") return setCrewLead(chatId, owner.id, expectedRevision, actor);
  return seedLegacyHumanOwnerFixture(chatId, owner.id, expectedRevision, actor);
}

export function seedLegacyHumanOwnerFixture(
  chatId: string,
  humanId: string,
  expectedRevision: number,
  actor: ChatActor,
): Chat {
  db.update(chat)
    .set({
      ownerKind: "human",
      ownerId: humanId,
      governanceRevision: expectedRevision + 1,
      updatedAt: new Date(),
    })
    .where(and(eq(chat.id, chatId), eq(chat.governanceRevision, expectedRevision)))
    .run();
  return getChat(chatId, actor.ctx);
}

export function crewInput(input: LegacyCrewInput): LegacyCrewInput {
  return input;
}
