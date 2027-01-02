import type { InheritedResources, MessageSkillSpan } from "../contracts/skill";
import type { AssistantInputContext } from "../contracts/assistant";
import type { ProjectContext } from "../domain/access";
import { isSkillName, skillToken } from "../lib/skill-token";
import type { SkillCatalog } from "./pi-host/skills";

const brand: unique symbol = Symbol("PreparedPiMessage");
const preparedMessages = new WeakSet<object>();
export type SkillWarning = Readonly<{
  messageId: string;
  name: string;
  reason: "resources_disabled" | "unknown_skill" | "session_skill_missing";
}>;
export type PreparedPiMessage = Readonly<{
  [brand]: true;
  messageId: string;
  text: string;
  warnings: readonly SkillWarning[];
  assistantContext?: AssistantInputContext;
}>;
export class MessageSkillError extends Error {
  constructor(
    readonly code: "message_skill_corrupt" | "skill_prompt_too_large" | "skill_catalog_unavailable",
  ) {
    super(code);
  }
}
const MAX_DELIVERY_BYTES = 256 * 1024;

function seal(
  messageId: string,
  text: string,
  warnings: readonly SkillWarning[],
  assistantContext?: AssistantInputContext,
): PreparedPiMessage {
  if (Buffer.byteLength(text, "utf8") > MAX_DELIVERY_BYTES)
    throw new MessageSkillError("skill_prompt_too_large");
  const prepared = Object.freeze({
    [brand]: true as const,
    messageId,
    text,
    warnings: Object.freeze([...warnings]),
    ...(assistantContext ? { assistantContext: Object.freeze(assistantContext) } : {}),
  });
  preparedMessages.add(prepared);
  return prepared;
}

export function assertPreparedPiMessage(value: PreparedPiMessage): void {
  if (!preparedMessages.has(value)) throw new Error("pi_message_not_prepared");
}

export function expandSkillSpans(
  messageId: string,
  body: string,
  spans: readonly MessageSkillSpan[],
  catalog: SkillCatalog | null,
  openedResources: InheritedResources,
): { text: string; warnings: readonly SkillWarning[] } {
  const warnings: SkillWarning[] = [];
  const pieces: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    const warn = (reason: SkillWarning["reason"]) =>
      warnings.push(Object.freeze({ messageId, name: span.name, reason }));
    if (
      !Number.isInteger(span.start) ||
      !Number.isInteger(span.end) ||
      span.start < cursor ||
      span.end <= span.start ||
      span.end > body.length ||
      !isSkillName(span.name) ||
      body.slice(span.start, span.end) !== skillToken(span.name)
    ) {
      throw new MessageSkillError("message_skill_corrupt");
    }
    pieces.push(body.slice(cursor, span.start));
    const definition = catalog?.byName.get(span.name);
    let replacement = body.slice(span.start, span.end);
    if (openedResources.kind === "disabled") warn("resources_disabled");
    else if (!catalog) throw new MessageSkillError("skill_catalog_unavailable");
    else if (!definition) warn("unknown_skill");
    else if (!openedResources.skillPaths.includes(definition.filePath))
      warn("session_skill_missing");
    else replacement = definition.block;
    pieces.push(replacement);
    cursor = span.end;
  }
  pieces.push(body.slice(cursor));
  return { text: pieces.join(""), warnings };
}

const xmlAttribute = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

function composeChatSideInvokedSkills(
  messageId: string,
  body: string,
  spans: readonly MessageSkillSpan[],
  descriptions: ReadonlyMap<string, string>,
  openedResources: InheritedResources,
): { text: string; warnings: readonly SkillWarning[] } {
  const names: string[] = [];
  const pieces: string[] = [];
  const warnings: SkillWarning[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (
      !Number.isInteger(span.start) ||
      !Number.isInteger(span.end) ||
      span.start < cursor ||
      span.end <= span.start ||
      span.end > body.length ||
      !isSkillName(span.name) ||
      body.slice(span.start, span.end) !== skillToken(span.name)
    ) {
      throw new MessageSkillError("message_skill_corrupt");
    }
    const warn = (reason: SkillWarning["reason"]) =>
      warnings.push(Object.freeze({ messageId, name: span.name, reason }));
    if (openedResources.kind === "disabled") warn("resources_disabled");
    else if (!descriptions.has(span.name)) warn("unknown_skill");
    pieces.push(body.slice(cursor, span.start));
    if (!names.includes(span.name)) names.push(span.name);
    cursor = span.end;
  }
  pieces.push(body.slice(cursor));
  const lines = ["<invoked_skills>"];
  for (const name of names) {
    const description =
      descriptions.get(name) ??
      (openedResources.kind === "disabled"
        ? "（当前未启用技能资源）"
        : "（未在当前技能目录中找到）");
    lines.push(
      `  <invoked_skill name="${xmlAttribute(name)}" description="${xmlAttribute(description.replace(/\r?\n/g, " "))}" />`,
    );
  }
  lines.push("</invoked_skills>");
  lines.push(
    "技能说明：以上是 Human 在本轮消息中调用的技能，只包含名称和描述，完整正文尚未加载。需要完整指令时调用 sprout_load_skill({name})；交办工作侧时 sprout_dispatch 会自动携带这些技能，无需把技能正文写进 body。",
  );
  const stripped = pieces.join("");
  return {
    text: stripped ? `${lines.join("\n")}\n\n${stripped}` : lines.join("\n"),
    warnings,
  };
}

export async function prepareChatSideMessage(
  input: Readonly<{
    projectId: string;
    chatId: string;
    messageId: string;
    assistantContext?: AssistantInputContext;
  }>,
  openedResources: InheritedResources,
  ctx: ProjectContext,
): Promise<PreparedPiMessage> {
  const { getChat } = await import("../domain/chat");
  const { db } = await import("../db");
  const { message } = await import("../db/schema");
  const { and, eq } = await import("drizzle-orm");
  const { readSkillsFor } = await import("../domain/message-skill");
  const chat = getChat(input.chatId, ctx);
  if (chat.projectId !== input.projectId) throw new Error("skill_message_scope_mismatch");
  const row = db
    .select()
    .from(message)
    .where(and(eq(message.id, input.messageId), eq(message.chatId, chat.id)))
    .get();
  if (!row) throw new Error("skill_message_not_found");
  const spans = readSkillsFor(chat.id, [row.id]).get(row.id) ?? [];
  if (!spans.length) return seal(row.id, row.body, [], input.assistantContext);
  const descriptions = new Map<string, string>();
  if (openedResources.kind === "enabled") {
    const { resolveSkillScope, readSkillCatalog } = await import("./pi-host/skills");
    let catalog: SkillCatalog;
    try {
      catalog = await readSkillCatalog(resolveSkillScope(input.projectId, ctx), "fresh");
    } catch {
      throw new MessageSkillError("skill_catalog_unavailable");
    }
    for (const name of new Set(spans.map((span) => span.name))) {
      const definition = catalog.byName.get(name);
      if (!definition) continue;
      if (!openedResources.skillPaths.includes(definition.filePath)) continue;
      descriptions.set(name, definition.option.description);
    }
  }
  const composed = composeChatSideInvokedSkills(
    row.id,
    row.body,
    spans,
    descriptions,
    openedResources,
  );
  return seal(row.id, composed.text, composed.warnings, input.assistantContext);
}

export async function preparePiMessage(
  input: Readonly<{ projectId: string; chatId: string; messageId: string }>,
  openedResources: InheritedResources,
  ctx: ProjectContext,
): Promise<PreparedPiMessage> {
  const { getChat } = await import("../domain/chat");
  const { db } = await import("../db");
  const { message, webhookTrigger } = await import("../db/schema");
  const { and, eq, sql } = await import("drizzle-orm");
  const { readSkillsFor } = await import("../domain/message-skill");
  const {
    maskAttachmentTokens,
    readAttachmentsFor,
    readAttachmentSpansFor,
    unmaskAttachmentTokens,
    unreferencedAttachmentLines,
  } = await import("../domain/message-attachment");
  const chat = getChat(input.chatId, ctx);
  if (chat.projectId !== input.projectId) throw new Error("skill_message_scope_mismatch");
  const row = db
    .select()
    .from(message)
    .where(and(eq(message.id, input.messageId), eq(message.chatId, chat.id)))
    .get();
  if (!row) throw new Error("skill_message_not_found");
  let threadPrefix = "";
  if (chat.kind === "thread" && chat.thread) {
    const older = db
      .select({ id: message.id })
      .from(message)
      .where(
        and(
          eq(message.chatId, chat.id),
          sql`${message}.rowid < (select rowid from message where id = ${row.id})`,
        ),
      )
      .get();
    if (!older) {
      threadPrefix = [
        "[话题上下文]",
        `父会话：${chat.thread.parentChatId}`,
        `锚点消息：${chat.thread.anchorMessageId ?? "（空会话，无锚点）"}`,
        "这是一个临时话题。需要时用 sprout_read_chat 读取父会话或锚点之前的历史；结论可用 sprout_thread_send_back 发回父会话。",
      ].join("\n");
    }
  }
  const withThreadPrefix = (text: string): string =>
    threadPrefix ? `${threadPrefix}\n\n${text}` : text;
  if (row.senderKind === "automation") {
    const trigger = row.automationTriggerId
      ? db.select().from(webhookTrigger).where(eq(webhookTrigger.id, row.automationTriggerId)).get()
      : undefined;
    if (!trigger || trigger.messageId !== row.id) throw new Error("automation_message_corrupt");
    return seal(
      row.id,
      JSON.stringify({
        origin: trigger.source === "cron" ? "project_cron" : "project_webhook",
        ruleId: trigger.ruleId,
        triggerId: trigger.id,
        projectId: trigger.projectId,
        mode: trigger.mode,
        eventId: trigger.eventId,
        ruleRevision: trigger.snapshot.revision,
        recipientAgentProfileId: trigger.agentProfileId,
        content: JSON.parse(row.body),
      }),
      [],
    );
  }
  const spans = readSkillsFor(chat.id, [row.id]).get(row.id) ?? [];
  const attachmentSpans = readAttachmentSpansFor(chat.id, [row.id]).get(row.id) ?? [];
  const attachments = readAttachmentsFor(chat.id, [row.id]).get(row.id) ?? [];
  const attachmentById = new Map(attachments.map((item) => [item.id, item] as const));
  // 附件要送到 Agent 手里：等长哨兵先占住位置，展开技能后再换回带 id、路径与大小时的清单行。
  const masked = maskAttachmentTokens(row.body, attachmentSpans);
  const withAttachments = (text: string): string =>
    unmaskAttachmentTokens(text, attachmentSpans, attachmentById) +
    unreferencedAttachmentLines(attachments, attachmentSpans);
  if (!spans.length) return seal(row.id, withThreadPrefix(withAttachments(masked)), []);
  const { resolveSkillScope, readSkillCatalog } = await import("./pi-host/skills");
  const scope = resolveSkillScope(input.projectId, ctx);
  let catalog: SkillCatalog | null = null;
  if (openedResources.kind === "enabled") {
    try {
      catalog = await readSkillCatalog(scope, "fresh");
    } catch {
      throw new MessageSkillError("skill_catalog_unavailable");
    }
  }
  const expanded = expandSkillSpans(row.id, masked, spans, catalog, openedResources);
  return seal(row.id, withThreadPrefix(withAttachments(expanded.text)), expanded.warnings);
}

export function prepareSyntheticPiMessage(
  input: Readonly<{
    kind:
      | "task_start"
      | "resource_notice"
      | "assistant_work"
      | "assistant_human"
      | "assistant_work_input"
      | "delegation";
    messageId: string;
    text: string;
    assistantContext?: AssistantInputContext;
  }>,
): PreparedPiMessage {
  return seal(input.messageId, input.text, [], input.assistantContext);
}
