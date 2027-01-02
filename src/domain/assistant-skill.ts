import { and, asc, eq, ne, sql } from "drizzle-orm";
import type { MessageSkillSpan } from "../contracts/skill";
import { db } from "../db";
import { agentRunInput, message } from "../db/schema";
import { skillToken } from "../lib/skill-token";
import { readSkillCatalog, resolveSkillScope } from "../server/pi-host/skills";
import { AssistantError } from "./assistant-errors";
import { chatSidePrincipal } from "./assistant-principal";
import { readSkillsFor } from "./message-skill";

/** Deduped skill names invoked by non-cancelled Human inputs of this chat-side run. */
export function invokedHumanSkillNames(runId: string): string[] {
  const inputs = db
    .select({ messageId: message.id, chatId: message.chatId })
    .from(agentRunInput)
    .innerJoin(message, eq(message.id, agentRunInput.messageId))
    .where(
      and(
        eq(agentRunInput.runId, runId),
        eq(message.senderKind, "human"),
        ne(agentRunInput.disposition, "cancelled"),
      ),
    )
    .orderBy(asc(message.createdAt), asc(sql`${message}.rowid`))
    .all();
  const names: string[] = [];
  for (const input of inputs) {
    for (const span of readSkillsFor(input.chatId, [input.messageId]).get(input.messageId) ?? [])
      if (!names.includes(span.name)) names.push(span.name);
  }
  return names;
}

export function attachInvokedSkills(
  body: string,
  names: readonly string[],
): { body: string; spans: MessageSkillSpan[] } {
  const unique = names.filter((name, index) => names.indexOf(name) === index);
  if (!unique.length) return { body, spans: [] };
  const marker = "\n\n[Human 调用的技能，工作侧需要加载]\n";
  const tokens = unique.map((name) => skillToken(name));
  const finalBody = `${body}${marker}${tokens.join(" ")}`;
  let cursor = body.length + marker.length;
  const spans = unique.map((name, index) => {
    const token = tokens[index]!;
    const span = { name, start: cursor, end: cursor + token.length };
    cursor += token.length + 1;
    return span;
  });
  return { body: finalBody, spans };
}

export async function loadAssistantSkill(
  runId: string,
  userId: string,
  requestId: string,
  name: string,
): Promise<{ name: string; description: string; content: string }> {
  const source = chatSidePrincipal(runId, userId, requestId);
  let catalog;
  try {
    catalog = await readSkillCatalog(
      resolveSkillScope(source.current.projectId, source.ctx),
      "fresh",
    );
  } catch {
    throw new AssistantError("not_found");
  }
  const definition = catalog.byName.get(name);
  if (!definition) throw new AssistantError("not_found");
  if (
    definition.disableModelInvocation &&
    !invokedHumanSkillNames(runId).includes(definition.option.name)
  )
    throw new AssistantError("not_found");
  return {
    name: definition.option.name,
    description: definition.option.description,
    content: definition.body,
  };
}
