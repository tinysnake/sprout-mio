import { and, asc, desc, eq, gt, inArray, isNull, lt, or } from "drizzle-orm";
import { db } from "../db";
import {
  agentInstance,
  agentProfile,
  agentRun,
  approvalCard,
  chat,
  chatEffectiveMember,
  chatThread,
  collabParticipant,
  delegation,
  environmentLease,
  leaseMutation,
  projectMember,
  user,
} from "../db/schema";
import type { ObserveInput } from "../contracts/assistant";
import { OBSERVE_LIMITS as LIMITS } from "../contracts/assistant";
import type { ObserveResponse } from "../contracts/assistant-response";
import { chatDisplayTitle } from "../contracts/chat";
import type { ProjectContext } from "./access";
import { assertProjectAccess } from "./access";
import { getApprovalDashboard } from "./approval-card";
import { getChat, listMessageWindow } from "./chat";
import { getProjectTasks, getTaskDetail } from "./task";
import { AssistantError } from "./assistant-errors";

type Key = (string | number | null)[];
type CursorBinding = {
  projectId: string;
  view: string;
  objectId: string;
  list: string;
};
type CursorPayload = CursorBinding & { v: 1; after: Key };

function encodeCursor(binding: CursorBinding, after: Key): string {
  const payload: CursorPayload = { v: 1, ...binding, after };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(token: string, binding: CursorBinding): Key {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(token)) throw new Error("bad cursor");
    const parsed = JSON.parse(
      Buffer.from(token, "base64url").toString("utf8"),
    ) as Partial<CursorPayload>;
    if (
      parsed.v !== 1 ||
      parsed.projectId !== binding.projectId ||
      parsed.view !== binding.view ||
      parsed.objectId !== binding.objectId ||
      parsed.list !== binding.list ||
      !Array.isArray(parsed.after)
    )
      throw new Error("cursor binding mismatch");
    return parsed.after;
  } catch {
    throw new AssistantError("not_found");
  }
}

function compareKey(a: Key, b: Key): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const av = a[i];
    const bv = b[i];
    if (av === bv) continue;
    if (av === null || av === undefined) return -1;
    if (bv === null || bv === undefined) return 1;
    if (typeof av === "number" && typeof bv === "number") return av < bv ? -1 : 1;
    const as = String(av);
    const bs = String(bv);
    return as < bs ? -1 : 1;
  }
  return 0;
}

function pageSorted<T>(args: {
  items: T[];
  after: Key | undefined;
  binding: CursorBinding;
  keyOf: (item: T) => Key;
  compare: (a: Key, b: Key) => number;
  limit: number;
}): {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
  truncated: boolean;
} {
  const sorted = [...args.items].sort((a, b) => args.compare(args.keyOf(a), args.keyOf(b)));
  const remaining = args.after
    ? sorted.filter((item) => args.compare(args.keyOf(item), args.after!) > 0)
    : sorted;
  const page = remaining.slice(0, args.limit);
  const hasMore = remaining.length > args.limit;
  const last = page.at(-1);
  return {
    items: page,
    nextCursor: hasMore && last ? encodeCursor(args.binding, args.keyOf(last)) : null,
    hasMore,
    truncated: hasMore,
  };
}

function truncate(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, max)}…`, truncated: true };
}

function chatName(row: typeof chat.$inferSelect, _names: Map<string, string>): string {
  if (row.title?.trim()) return row.title.trim();
  const participantNames = db
    .select({ name: agentProfile.name })
    .from(chatEffectiveMember)
    .innerJoin(agentProfile, eq(agentProfile.id, chatEffectiveMember.memberId))
    .where(and(eq(chatEffectiveMember.chatId, row.id), eq(chatEffectiveMember.memberKind, "agent")))
    .orderBy(asc(agentProfile.id))
    .all()
    .map((r: { name: string }) => r.name);
  return chatDisplayTitle({ kind: row.kind, title: row.title ?? undefined }, participantNames);
}

function displayNamesForChat(row: typeof chat.$inferSelect): string {
  return chatName(row, new Map());
}

function isVisibleChat(
  row: typeof chat.$inferSelect,
  projectId: string,
  ctx: ProjectContext,
): boolean {
  if (row.projectId !== projectId || row.archivedAt) return false;
  try {
    const readable = getChat(row.id, ctx);
    return readable.projectId === projectId && !readable.archivedAt;
  } catch {
    return false;
  }
}

function optionalVisibleChatRow(chatId: string, projectId: string, ctx: ProjectContext) {
  const row = db.select().from(chat).where(eq(chat.id, chatId)).get();
  return row && isVisibleChat(row, projectId, ctx) ? row : null;
}

function visibleChatRow(chatId: string, projectId: string, ctx: ProjectContext) {
  const row = db.select().from(chat).where(eq(chat.id, chatId)).get();
  if (!row || !isVisibleChat(row, projectId, ctx)) throw new AssistantError("not_found");
  return row;
}

/** Both ends of a delegation must be visible; callers filter before sorting/paging/counting. */
function visibleDelegations<T extends { parentCrewChatId: string; childChatId: string }>(
  delegations: T[],
  projectId: string,
  ctx: ProjectContext,
): T[] {
  const cache = new Map<string, boolean>();
  const visible = (id: string) => {
    let value = cache.get(id);
    if (value === undefined) {
      value = optionalVisibleChatRow(id, projectId, ctx) !== null;
      cache.set(id, value);
    }
    return value;
  };
  return delegations.filter((d) => visible(d.parentCrewChatId) && visible(d.childChatId));
}

function parentsOf(
  row: typeof chat.$inferSelect,
  projectId: string,
  ctx: ProjectContext,
): {
  chatId: string;
  kind: "dm" | "crew" | "delegation" | "thread" | "collab";
  title: string | null;
  relation: "collab" | "thread" | "delegation";
}[] {
  const ids: { id: string; relation: "collab" | "thread" | "delegation" }[] = [];
  if (row.kind === "thread") {
    const thread = db.select().from(chatThread).where(eq(chatThread.chatId, row.id)).get();
    if (thread) ids.push({ id: thread.parentChatId, relation: "thread" });
  } else if (row.kind === "delegation" && row.parentCrewChatId) {
    ids.push({ id: row.parentCrewChatId, relation: "delegation" });
  } else if (row.kind === "collab") {
    const participants = db
      .select({ entryChatId: collabParticipant.entryChatId })
      .from(collabParticipant)
      .where(eq(collabParticipant.collabChatId, row.id))
      .orderBy(asc(collabParticipant.entryChatId))
      .all();
    for (const participant of participants as { entryChatId: string }[])
      ids.push({ id: participant.entryChatId, relation: "collab" });
  }
  const unique = new Map<string, "collab" | "thread" | "delegation">();
  for (const item of ids) if (!unique.has(item.id)) unique.set(item.id, item.relation);
  return [...unique.entries()].flatMap(([id, relation]) => {
    const parent = db.select().from(chat).where(eq(chat.id, id)).get();
    if (!parent || !isVisibleChat(parent, projectId, ctx)) return [];
    return [{ chatId: parent.id, kind: parent.kind, title: parent.title, relation }];
  });
}

type Child = {
  chatId: string;
  kind: "dm" | "crew" | "delegation" | "thread" | "collab";
  title: string | null;
  name: string;
  relation: "collab" | "thread" | "delegation";
  parentKind: "collab" | "thread" | "delegation" | null;
  hasChildren: boolean;
  archived: boolean;
  updatedAt: string;
  _updatedMs: number;
  _row: typeof chat.$inferSelect;
};

function hasVisibleChildren(row: typeof chat.$inferSelect, ctx: ProjectContext): boolean {
  const threadRows = db
    .select({ child: chat })
    .from(chatThread)
    .innerJoin(chat, eq(chat.id, chatThread.chatId))
    .where(
      and(
        eq(chatThread.parentChatId, row.id),
        eq(chat.projectId, row.projectId),
        isNull(chat.archivedAt),
      ),
    )
    .all() as { child: typeof chat.$inferSelect }[];
  if (threadRows.some(({ child }) => isVisibleChat(child, row.projectId, ctx))) return true;
  if (row.kind === "crew" || row.kind === "delegation") {
    const children = db
      .select()
      .from(chat)
      .where(
        and(
          eq(chat.parentCrewChatId, row.id),
          eq(chat.projectId, row.projectId),
          eq(chat.kind, "delegation"),
          isNull(chat.archivedAt),
        ),
      )
      .all() as (typeof chat.$inferSelect)[];
    if (children.some((child) => isVisibleChat(child, row.projectId, ctx))) return true;
  }
  const collabs = db
    .select({ child: chat })
    .from(collabParticipant)
    .innerJoin(chat, eq(chat.id, collabParticipant.collabChatId))
    .where(
      and(
        eq(collabParticipant.entryChatId, row.id),
        eq(collabParticipant.projectId, row.projectId),
        eq(chat.kind, "collab"),
        isNull(chat.archivedAt),
      ),
    )
    .all() as { child: typeof chat.$inferSelect }[];
  return collabs.some(({ child }) => isVisibleChat(child, row.projectId, ctx));
}

function childrenOf(row: typeof chat.$inferSelect, ctx: ProjectContext, limit?: number): Child[] {
  const children: Child[] = [];
  const seen = new Set<string>();
  const add = (child: typeof chat.$inferSelect, relation: "collab" | "thread" | "delegation") => {
    if (
      child.projectId !== row.projectId ||
      child.archivedAt ||
      seen.has(child.id) ||
      !isVisibleChat(child, row.projectId, ctx)
    )
      return;
    seen.add(child.id);
    children.push({
      chatId: child.id,
      kind: child.kind,
      title: child.title,
      name: displayNamesForChat(child),
      relation,
      parentKind: relation,
      hasChildren: hasVisibleChildren(child, ctx),
      archived: false,
      updatedAt: child.updatedAt.toISOString(),
      _updatedMs: child.updatedAt.getTime(),
      _row: child,
    });
  };

  const threads = db
    .select({ chat: chat })
    .from(chatThread)
    .innerJoin(chat, eq(chat.id, chatThread.chatId))
    .where(and(eq(chatThread.parentChatId, row.id), eq(chat.projectId, row.projectId)))
    .all();
  for (const { chat: child } of threads as { chat: typeof chat.$inferSelect }[])
    add(child, "thread");

  if (row.kind === "crew" || row.kind === "delegation") {
    const delegations = db
      .select()
      .from(chat)
      .where(
        and(
          eq(chat.parentCrewChatId, row.id),
          eq(chat.projectId, row.projectId),
          eq(chat.kind, "delegation"),
        ),
      )
      .all();
    for (const child of delegations) add(child, "delegation");
  }

  const collabs = db
    .select({ chat: chat })
    .from(collabParticipant)
    .innerJoin(chat, eq(chat.id, collabParticipant.collabChatId))
    .where(
      and(
        eq(collabParticipant.entryChatId, row.id),
        eq(collabParticipant.projectId, row.projectId),
        eq(chat.kind, "collab"),
      ),
    )
    .all();
  for (const { chat: child } of collabs as { chat: typeof chat.$inferSelect }[])
    add(child, "collab");

  children.sort((a, b) => {
    if (a._updatedMs !== b._updatedMs) return b._updatedMs - a._updatedMs;
    return a.chatId < b.chatId ? -1 : a.chatId > b.chatId ? 1 : 0;
  });
  return limit === undefined ? children : children.slice(0, limit);
}

function toChildNode(child: Child) {
  return {
    chatId: child.chatId,
    kind: child.kind,
    title: child.title,
    name: child.name,
    relation: child.relation,
    parentKind: child.parentKind,
    hasChildren: child.hasChildren,
    archived: child.archived,
  };
}

function primaryAgentOf(row: typeof chat.$inferSelect): string | null {
  if (row.kind === "thread") {
    const thread = db.select().from(chatThread).where(eq(chatThread.chatId, row.id)).get();
    return thread?.agentProfileId ?? null;
  }
  if (row.kind === "delegation") {
    const d = db.select().from(delegation).where(eq(delegation.childChatId, row.id)).get();
    return d?.workerProfileId ?? null;
  }
  if (row.kind === "dm") {
    const member = db
      .select({ memberId: chatEffectiveMember.memberId })
      .from(chatEffectiveMember)
      .where(
        and(eq(chatEffectiveMember.chatId, row.id), eq(chatEffectiveMember.memberKind, "agent")),
      )
      .orderBy(asc(chatEffectiveMember.memberId))
      .get();
    return member?.memberId ?? null;
  }
  return null;
}

function workerProfileOf(row: typeof chat.$inferSelect): string | null {
  if (row.kind !== "delegation") return null;
  return (
    db.select().from(delegation).where(eq(delegation.childChatId, row.id)).get()?.workerProfileId ??
    null
  );
}

function chatNode(row: typeof chat.$inferSelect, ctx: ProjectContext) {
  return {
    chatId: row.id,
    kind: row.kind,
    name: displayNamesForChat(row),
    title: row.title,
    parentChatIds: parentsOf(row, row.projectId, ctx).map((p) => p.chatId),
    primaryAgentProfileId: primaryAgentOf(row),
    leadProfileId: row.leadProfileId ?? null,
    workerProfileId: workerProfileOf(row),
    archived: row.archivedAt !== null,
    hasChildren: hasVisibleChildren(row, ctx),
    children: [] as ReturnType<typeof toChildNode>[],
    childrenNextCursor: null as string | null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function chatRefOf(row: typeof chat.$inferSelect) {
  return { chatId: row.id, kind: row.kind, title: row.title };
}

function projectView(
  projectId: string,
  ctx: ProjectContext,
  input: Extract<ObserveInput, { view: "project" }>,
  observedAt: string,
): ObserveResponse {
  const project = assertProjectAccess(ctx, projectId);
  const bindingBase = { projectId, view: "project", objectId: "" } as const;

  const agentRows = db
    .select({ profile: agentProfile })
    .from(projectMember)
    .innerJoin(agentProfile, eq(agentProfile.id, projectMember.agentProfileId))
    .where(and(eq(projectMember.projectId, projectId), eq(agentProfile.createdBy, ctx.userId)))
    .all() as { profile: typeof agentProfile.$inferSelect }[];
  const agentRowsBase = agentRows.map(({ profile }) => ({
    profile,
    agentProfileId: profile.id,
    name: profile.name,
    jobTitle: profile.jobTitle,
    description: profile.description,
    chatSideEnabled: profile.chatSideEnabled,
    chatSideAssistant: profile.chatSideAssistant,
  }));
  const agentPage = pageSorted({
    items: agentRowsBase,
    after: input.agentCursor
      ? decodeCursor(input.agentCursor, { ...bindingBase, list: "agents" })
      : undefined,
    binding: { ...bindingBase, list: "agents" },
    keyOf: (item) => [item.name, item.agentProfileId],
    compare: compareKey,
    limit: LIMITS.pageDefault,
  });
  const pageAgentIds = agentPage.items.map((item) => item.profile.id);
  const dmCandidates =
    pageAgentIds.length === 0
      ? []
      : db
          .select({
            memberId: chatEffectiveMember.memberId,
            chat,
          })
          .from(chatEffectiveMember)
          .innerJoin(chat, eq(chat.id, chatEffectiveMember.chatId))
          .where(
            and(
              inArray(chatEffectiveMember.memberId, pageAgentIds),
              eq(chatEffectiveMember.memberKind, "agent"),
              eq(chat.projectId, projectId),
              eq(chat.kind, "dm"),
              isNull(chat.archivedAt),
            ),
          )
          .orderBy(desc(chat.updatedAt), asc(chat.id))
          .all();
  const dmByAgent = new Map<string, string>();
  const dmVisibility = new Map<string, boolean>();
  for (const { memberId, chat: candidate } of dmCandidates) {
    if (dmVisibility.get(candidate.id) === false) continue;
    if (!dmVisibility.has(candidate.id))
      dmVisibility.set(candidate.id, isVisibleChat(candidate, projectId, ctx));
    if (dmVisibility.get(candidate.id) && !dmByAgent.has(memberId))
      dmByAgent.set(memberId, candidate.id);
  }
  const agents = {
    ...agentPage,
    items: agentPage.items.map((item) => ({
      agentProfileId: item.agentProfileId,
      name: item.name,
      jobTitle: item.jobTitle,
      description: item.description,
      chatSideEnabled: item.chatSideEnabled,
      chatSideAssistant: item.chatSideAssistant,
      dmChatId: dmByAgent.get(item.profile.id) ?? null,
    })),
  };

  const topRows: (typeof chat.$inferSelect)[] = db
    .select()
    .from(chat)
    .where(
      and(
        eq(chat.projectId, projectId),
        isNull(chat.archivedAt),
        inArray(chat.kind, ["dm", "crew"]),
      ),
    )
    .all() as (typeof chat.$inferSelect)[];
  const topItems = topRows
    .filter((row) => isVisibleChat(row, projectId, ctx))
    .map((row) => ({ row, updatedMs: row.updatedAt.getTime(), id: row.id }));
  const chatPage = pageSorted({
    items: topItems,
    after: input.chatCursor
      ? decodeCursor(input.chatCursor, { ...bindingBase, list: "chats" })
      : undefined,
    binding: { ...bindingBase, list: "chats" },
    keyOf: (item) => [item.updatedMs, item.id],
    compare: (a, b) => {
      if (a[0] !== b[0]) return (b[0] as number) - (a[0] as number);
      return compareKey([a[1]], [b[1]]);
    },
    limit: LIMITS.pageDefault,
  });
  const chatItems = chatPage.items.map(({ row }) => {
    const node = chatNode(row, ctx);
    const allChildren = childrenOf(row, ctx);
    const children = allChildren.slice(0, LIMITS.childDefault).map(toChildNode);
    node.children = children;
    if (allChildren.length > LIMITS.childDefault) {
      const last = children.at(-1);
      const lastChild = allChildren.find((c) => c.chatId === last?.chatId);
      if (lastChild)
        node.childrenNextCursor = encodeCursor(
          { projectId, view: "chat", objectId: row.id, list: "children" },
          [lastChild._updatedMs, lastChild.chatId],
        );
    }
    return node;
  });

  return {
    view: "project",
    projectId,
    observedAt,
    project: {
      id: project.id,
      name: project.name,
      kind: project.kind,
      description: project.description ?? null,
      agentPrompt: project.agentPrompt ?? null,
    },
    agents,
    chats: {
      items: chatItems,
      nextCursor: chatPage.nextCursor,
      hasMore: chatPage.hasMore,
      truncated: chatPage.truncated,
    },
  };
}

function messageItems(
  chatId: string,
  ctx: ProjectContext,
  input: Extract<ObserveInput, { view: "chat" }>,
  projectId: string,
) {
  const binding: CursorBinding = {
    projectId,
    view: "chat",
    objectId: chatId,
    list: "messages",
  };
  const decoded = input.messageCursor ? decodeCursor(input.messageCursor, binding) : undefined;
  const before = decoded ? (decoded[0] as string) : undefined;
  const relatedDelegations = (
    db
      .select({ delegation })
      .from(delegation)
      .where(
        and(
          eq(delegation.projectId, projectId),
          or(eq(delegation.parentCrewChatId, chatId), eq(delegation.childChatId, chatId)),
        ),
      )
      .all() as { delegation: typeof delegation.$inferSelect }[]
  ).map(({ delegation }) => delegation);
  const visibleDelegationIds = new Set(
    visibleDelegations(relatedDelegations, projectId, ctx).map((item) => item.id),
  );
  const excludeDelegationIds = relatedDelegations
    .filter((item) => !visibleDelegationIds.has(item.id))
    .map((item) => item.id);
  const window = listMessageWindow(chatId, ctx, {
    ...(before ? { before } : {}),
    limit: LIMITS.messageDefault,
    excludeDelegationIds,
  });
  const items = window.messages
    .filter((m) => m.senderKind !== ("assistant_brain_wake" as never))
    .map((m) => {
      const body = truncate(m.body, LIMITS.messageChars);
      let senderName: string | null = null;
      if (m.senderKind === "agent") {
        senderName =
          db
            .select({ name: agentProfile.name })
            .from(agentProfile)
            .where(eq(agentProfile.id, m.senderId))
            .get()?.name ?? null;
      } else if (m.senderKind === "human") {
        senderName =
          db.select({ name: user.name }).from(user).where(eq(user.id, m.senderId)).get()?.name ??
          null;
      }
      const senderKind =
        m.senderKind === ("assistant_brain_wake" as never) ? "system_event" : m.senderKind;
      return {
        messageId: m.id,
        senderKind: senderKind as
          | "human"
          | "agent"
          | "automation"
          | "assistant_event"
          | "assistant_work"
          | "delegation_event"
          | "system_event",
        senderId: m.senderId,
        senderName,
        body: body.text,
        truncated: body.truncated,
        createdAt: m.createdAt,
      };
    });
  const nextCursor =
    window.hasOlder && window.olderCursor ? encodeCursor(binding, [window.olderCursor]) : null;
  return {
    items,
    nextCursor,
    hasMore: window.hasOlder,
    truncated: window.hasOlder,
  };
}

function chatView(
  projectId: string,
  ctx: ProjectContext,
  input: Extract<ObserveInput, { view: "chat" }>,
  observedAt: string,
  liveActivity: (runId: string) => unknown,
): ObserveResponse {
  assertProjectAccess(ctx, projectId);
  const row = visibleChatRow(input.chatId, projectId, ctx);
  const node = chatNode(row, ctx);
  const parents = parentsOf(row, projectId, ctx);
  const childBinding: CursorBinding = {
    projectId,
    view: "chat",
    objectId: row.id,
    list: "children",
  };
  const childAfter = input.childCursor ? decodeCursor(input.childCursor, childBinding) : undefined;
  const childPage = pageSorted({
    items: childrenOf(row, ctx),
    after: childAfter,
    binding: childBinding,
    keyOf: (c) => [c._updatedMs, c.chatId],
    compare: (a, b) => {
      if (a[0] !== b[0]) return (b[0] as number) - (a[0] as number);
      return compareKey([a[1]], [b[1]]);
    },
    limit: LIMITS.childDefault,
  });
  node.children = childPage.items.map(toChildNode);
  node.childrenNextCursor = childPage.nextCursor;

  if (input.runId) {
    const run = db
      .select()
      .from(agentRun)
      .where(
        and(
          eq(agentRun.id, input.runId),
          eq(agentRun.chatId, row.id),
          eq(agentRun.projectId, projectId),
        ),
      )
      .get();
    if (!run) throw new AssistantError("not_found");
    const active = run.status === "queued" || run.status === "running";
    const activity = boundedActivity(active ? (liveActivity(run.id) ?? null) : run.activity);
    return {
      view: "chat",
      projectId,
      observedAt,
      chat: node,
      parents,
      run: {
        runId: run.id,
        instanceId: run.instanceId,
        agentProfileId:
          db
            .select({ agentProfileId: agentInstance.agentProfileId })
            .from(agentInstance)
            .where(eq(agentInstance.id, run.instanceId))
            .get()?.agentProfileId ?? null,
        side: run.side,
        status: run.status,
        queuedAt: run.queuedAt.toISOString(),
        startedAt: run.startedAt?.toISOString() ?? null,
        settledAt: run.settledAt?.toISOString() ?? null,
        errorCode: run.errorCode ?? null,
        errorMessage: run.errorMessage ? truncate(run.errorMessage, LIMITS.detailChars).text : null,
        assistantMessageId: run.assistantMessageId ?? null,
      },
      activity,
      basis: active ? "live" : "settled",
    };
  }

  const messages = messageItems(row.id, ctx, input, projectId);
  const runBinding: CursorBinding = { projectId, view: "chat", objectId: row.id, list: "runs" };
  const runAfter = input.runCursor ? decodeCursor(input.runCursor, runBinding) : undefined;
  if (runAfter && (typeof runAfter[0] !== "number" || typeof runAfter[1] !== "string"))
    throw new AssistantError("not_found");
  type RunPageRow = Pick<
    typeof agentRun.$inferSelect,
    "id" | "instanceId" | "side" | "status" | "queuedAt" | "startedAt" | "settledAt"
  >;
  const runRows = db
    .select({
      id: agentRun.id,
      instanceId: agentRun.instanceId,
      side: agentRun.side,
      status: agentRun.status,
      queuedAt: agentRun.queuedAt,
      startedAt: agentRun.startedAt,
      settledAt: agentRun.settledAt,
    })
    .from(agentRun)
    .where(
      and(
        eq(agentRun.chatId, row.id),
        eq(agentRun.projectId, projectId),
        runAfter
          ? or(
              lt(agentRun.queuedAt, new Date(runAfter[0] as number)),
              and(
                eq(agentRun.queuedAt, new Date(runAfter[0] as number)),
                gt(agentRun.id, runAfter[1] as string),
              ),
            )
          : undefined,
      ),
    )
    .orderBy(desc(agentRun.queuedAt), asc(agentRun.id))
    .limit(LIMITS.runDefault + 1)
    .all() as RunPageRow[];
  const runsHasMore = runRows.length > LIMITS.runDefault;
  const runPageRows = runsHasMore ? runRows.slice(0, LIMITS.runDefault) : runRows;
  const lastRun = runPageRows.at(-1);
  const runsPage = {
    items: runPageRows,
    nextCursor:
      runsHasMore && lastRun
        ? encodeCursor(runBinding, [lastRun.queuedAt.getTime(), lastRun.id])
        : null,
    hasMore: runsHasMore,
    truncated: runsHasMore,
  };
  const runItems = runsPage.items.map((run) => ({
    runId: run.id,
    instanceId: run.instanceId,
    agentProfileId:
      db
        .select({ agentProfileId: agentInstance.agentProfileId })
        .from(agentInstance)
        .where(eq(agentInstance.id, run.instanceId))
        .get()?.agentProfileId ?? null,
    side: run.side,
    status: run.status,
    queuedAt: run.queuedAt.toISOString(),
    startedAt: run.startedAt?.toISOString() ?? null,
    settledAt: run.settledAt?.toISOString() ?? null,
  }));

  const delBinding: CursorBinding = {
    projectId,
    view: "chat",
    objectId: row.id,
    list: "delegations",
  };
  const delegationRows = visibleDelegations(
    (
      db
        .select({ delegation })
        .from(delegation)
        .where(
          and(
            eq(delegation.projectId, projectId),
            or(eq(delegation.parentCrewChatId, row.id), eq(delegation.childChatId, row.id)),
          ),
        )
        .all() as { delegation: typeof delegation.$inferSelect }[]
    ).map(({ delegation }) => delegation),
    projectId,
    ctx,
  );
  const delegationsPage = pageSorted({
    items: delegationRows,
    after: input.delegationCursor ? decodeCursor(input.delegationCursor, delBinding) : undefined,
    binding: delBinding,
    keyOf: (d) => [d.updatedAt.getTime(), d.id],
    compare: (a, b) => {
      if (a[0] !== b[0]) return (b[0] as number) - (a[0] as number);
      return compareKey([a[1]], [b[1]]);
    },
    limit: LIMITS.delegationDefault,
  });
  const delegationItems = delegationsPage.items.map((d) => {
    const worker = db
      .select({ name: agentProfile.name })
      .from(agentProfile)
      .where(eq(agentProfile.id, d.workerProfileId))
      .get();
    return {
      delegationId: d.id,
      parentCrewChatId: d.parentCrewChatId,
      childChatId: d.childChatId,
      workerProfileId: d.workerProfileId,
      workerName: worker?.name ?? null,
      requestSummary: truncate(d.requestSummary, LIMITS.bodyChars).text,
      status: d.status,
      attempt: d.attempt,
      resultRevision: d.resultRevision,
      blockerReason:
        d.status === "blocked"
          ? truncate(d.terminalSummary ?? "", LIMITS.detailChars).text || null
          : null,
      updatedAt: d.updatedAt.toISOString(),
      settledAt: d.settledAt?.toISOString() ?? null,
    };
  });

  const collabRows = db
    .select({ entryChatId: collabParticipant.entryChatId })
    .from(collabParticipant)
    .where(eq(collabParticipant.collabChatId, row.id))
    .orderBy(asc(collabParticipant.entryChatId))
    .all() as { entryChatId: string }[];
  const collabParticipants =
    row.kind === "collab"
      ? collabRows.flatMap(({ entryChatId }) => {
          const c = db.select().from(chat).where(eq(chat.id, entryChatId)).get();
          if (!c || !isVisibleChat(c, projectId, ctx)) return [];
          return [chatRefOf(c)];
        })
      : undefined;

  return {
    view: "chat",
    projectId,
    observedAt,
    chat: { ...node, ...(collabParticipants ? { collabParticipants } : {}) },
    parents,
    children: {
      items: childPage.items.map(toChildNode),
      nextCursor: childPage.nextCursor,
      hasMore: childPage.hasMore,
      truncated: childPage.truncated,
    },
    messages,
    runs: {
      items: runItems,
      nextCursor: runsPage.nextCursor,
      hasMore: runsPage.hasMore,
      truncated: runsPage.truncated,
    },
    delegations: {
      items: delegationItems,
      nextCursor: delegationsPage.nextCursor,
      hasMore: delegationsPage.hasMore,
      truncated: delegationsPage.truncated,
    },
  };
}

function boundedActivity(activity: unknown): unknown {
  if (!activity || typeof activity !== "object") return null;
  const value = activity as {
    current?: unknown;
    entries?: unknown[];
    updatedAt?: string;
  };
  const step = (raw: unknown) => {
    if (!raw || typeof raw !== "object") return raw;
    const item = raw as Record<string, unknown>;
    return {
      id: item.id,
      kind: item.kind,
      label:
        typeof item.label === "string" ? truncate(item.label, LIMITS.titleChars).text : item.label,
      ...(typeof item.detail === "string"
        ? { detail: truncate(item.detail, LIMITS.activityDetailChars).text }
        : {}),
      ...(typeof item.toolName === "string"
        ? { toolName: truncate(item.toolName, LIMITS.titleChars).text }
        : {}),
      startedAt: item.startedAt,
      ...(item.finishedAt === undefined ? {} : { finishedAt: item.finishedAt }),
      status: item.status,
      ...(item.durationMs === undefined ? {} : { durationMs: item.durationMs }),
    };
  };
  const entries = Array.isArray(value.entries) ? value.entries : [];
  return {
    current: value.current ? step(value.current) : null,
    entries: entries.slice(0, LIMITS.activityDefault).map(step),
    updatedAt: value.updatedAt,
    truncated: entries.length > LIMITS.activityDefault,
  };
}

function taskSummaryOf(detail: ReturnType<typeof getTaskDetail>) {
  return {
    taskId: detail.task.id,
    status: detail.task.status,
    title: truncate(detail.task.title, LIMITS.titleChars).text,
    revision: detail.task.revision,
    chatId: detail.task.chatId ?? null,
    responsibility: detail.responsibility ?? null,
    checklist: {
      total: detail.checklist.length,
      checked: detail.checklist.filter((i) => i.checked).length,
    },
    recordCount: detail.records.length,
    lastRecordRef:
      detail.lastRecord && detail.lastRecord.visibility === "readable"
        ? detail.lastRecord.messageId
        : null,
    updatedAt: detail.task.updatedAt,
  };
}

function blockersForTask(
  taskId: string,
  projectId: string,
  ctx: ProjectContext,
  chatId: string | null,
  status: string,
): {
  kind: string;
  source: string;
  sourceId: string;
  summary: string;
  recordedAt: string | null;
}[] {
  const blockers: {
    kind: string;
    source: string;
    sourceId: string;
    summary: string;
    recordedAt: string | null;
  }[] = [];
  if (status === "proposed") {
    blockers.push({
      kind: "awaiting_assignment",
      source: "task",
      sourceId: taskId,
      summary: "任务尚未分配",
      recordedAt: null,
    });
  }
  if (chatId && optionalVisibleChatRow(chatId, projectId, ctx)) {
    const blocked = db
      .select({ delegation })
      .from(delegation)
      .where(
        and(
          eq(delegation.projectId, projectId),
          eq(delegation.status, "blocked"),
          or(eq(delegation.parentCrewChatId, chatId), eq(delegation.childChatId, chatId)),
        ),
      )
      .all();
    const blockedRows = visibleDelegations(
      (blocked as { delegation: typeof delegation.$inferSelect }[]).map(
        ({ delegation }) => delegation,
      ),
      projectId,
      ctx,
    );
    for (const d of blockedRows) {
      blockers.push({
        kind: "delegation_blocked",
        source: "delegation",
        sourceId: d.id,
        summary: truncate(d.terminalSummary ?? "", LIMITS.detailChars).text,
        recordedAt: d.updatedAt.toISOString(),
      });
    }
    const approvals = db
      .select()
      .from(approvalCard)
      .where(
        and(
          eq(approvalCard.projectId, projectId),
          eq(approvalCard.chatId, chatId),
          eq(approvalCard.kind, "blocking"),
          eq(approvalCard.status, "waiting"),
        ),
      )
      .all();
    for (const card of approvals) {
      blockers.push({
        kind: "approval_blocking",
        source: "approval_card",
        sourceId: card.id,
        summary: truncate(card.title, LIMITS.detailChars).text,
        recordedAt: card.updatedAt.toISOString(),
      });
    }
    const runs = db
      .select()
      .from(agentRun)
      .where(
        and(
          eq(agentRun.projectId, projectId),
          eq(agentRun.chatId, chatId),
          inArray(agentRun.status, ["queued", "running"]),
        ),
      )
      .all();
    for (const run of runs) {
      if (run.humanRequiredAt === null) continue;
      blockers.push({
        kind: "run_human_required",
        source: "run",
        sourceId: run.id,
        summary: truncate(run.errorMessage ?? "运行等待 Human 处理", LIMITS.detailChars).text,
        recordedAt: run.humanRequiredAt.toISOString(),
      });
    }
  }
  return blockers;
}

function taskView(
  projectId: string,
  ctx: ProjectContext,
  input: Extract<ObserveInput, { view: "task" }>,
  observedAt: string,
): ObserveResponse {
  assertProjectAccess(ctx, projectId);
  if (input.taskId) {
    const detail = getTaskDetail(input.taskId, ctx);
    if (detail.task.projectId !== projectId) throw new AssistantError("not_found");
    const chatRow = detail.chat ? optionalVisibleChatRow(detail.chat.id, projectId, ctx) : null;
    const chatRef = chatRow ? chatRefOf(chatRow) : null;
    const blockers = blockersForTask(
      detail.task.id,
      projectId,
      ctx,
      chatRow ? chatRow.id : null,
      detail.task.status,
    )
      .sort((a, b) => {
        const at = a.recordedAt ? Date.parse(a.recordedAt) : 0;
        const bt = b.recordedAt ? Date.parse(b.recordedAt) : 0;
        if (at !== bt) return bt - at;
        return a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0;
      })
      .slice(0, LIMITS.attentionMax);
    const summary = taskSummaryOf(detail);
    const title = truncate(detail.task.title, LIMITS.titleChars);
    const description = truncate(detail.task.description, LIMITS.bodyChars);
    const constraints = truncate(detail.task.constraints, LIMITS.detailChars);
    const completionRequirements = truncate(detail.task.completionRequirements, LIMITS.detailChars);
    const checklistItems = detail.checklist.slice().sort((a, b) => a.position - b.position);
    return {
      view: "task",
      projectId,
      observedAt,
      task: {
        ...summary,
        truncated:
          title.truncated ||
          description.truncated ||
          constraints.truncated ||
          completionRequirements.truncated ||
          checklistItems.length > LIMITS.checklistDefault ||
          checklistItems
            .slice(0, LIMITS.checklistDefault)
            .some((item) => truncate(item.body, LIMITS.checklistItemChars).truncated) ||
          blockers.length >= LIMITS.attentionMax,
        chatId: chatRef ? chatRef.chatId : null,
        title: title.text,
        description: description.text,
        constraints: constraints.text,
        completionRequirements: completionRequirements.text,
        chat: chatRef,
        checklistItems: checklistItems.slice(0, LIMITS.checklistDefault).map((item) => ({
          id: item.id,
          body: truncate(item.body, LIMITS.checklistItemChars).text,
          checked: item.checked,
          position: item.position,
        })),
        blockers,
      },
    };
  }
  const binding: CursorBinding = { projectId, view: "task", objectId: "", list: "tasks" };
  const after = input.taskCursor ? decodeCursor(input.taskCursor, binding) : undefined;
  const view = getProjectTasks(projectId, ctx);
  const items = view.items.map((s: ReturnType<typeof getProjectTasks>["items"][number]) => ({
    taskId: s.id,
    status: s.status,
    title: truncate(s.title, LIMITS.titleChars).text,
    revision: s.revision,
    chatId: s.chatId && optionalVisibleChatRow(s.chatId, projectId, ctx) ? s.chatId : null,
    responsibility: s.responsibility ?? null,
    checklist: s.checklist,
    recordCount: s.recordCount,
    lastRecordRef: s.lastRecordRef?.messageId ?? null,
    updatedAt: s.updatedAt,
    _ms: Date.parse(s.updatedAt),
    _id: s.id,
  }));
  const taskPage = pageSorted({
    items,
    after,
    binding,
    keyOf: (t) => [t._ms, t._id],
    compare: (a, b) => {
      if (a[0] !== b[0]) return (b[0] as number) - (a[0] as number);
      return compareKey([a[1]], [b[1]]);
    },
    limit: LIMITS.pageDefault,
  });
  return {
    view: "task",
    projectId,
    observedAt,
    tasks: {
      items: taskPage.items.map(({ _ms, _id, ...rest }) => {
        void _ms;
        void _id;
        return rest;
      }),
      nextCursor: taskPage.nextCursor,
      hasMore: taskPage.hasMore,
      truncated: taskPage.truncated,
    },
  };
}

function attentionView(
  projectId: string,
  ctx: ProjectContext,
  input: Extract<ObserveInput, { view: "attention" }>,
  observedAt: string,
  now: Date,
): ObserveResponse {
  assertProjectAccess(ctx, projectId);
  const bindingBase = { projectId, view: "attention", objectId: "" } as const;
  const dashboard = getApprovalDashboard({ projectId }, ctx, now);
  const approvals = [...dashboard.blocking, ...dashboard.nonBlocking]
    .filter((view) => optionalVisibleChatRow(view.chatId, projectId, ctx) !== null)
    .map((view) => ({
      cardId: view.id,
      kind: view.kind,
      status: view.status,
      title: truncate(view.title, LIMITS.titleChars).text,
      summary: view.description ? truncate(view.description, LIMITS.detailChars).text : null,
      chatId: view.chatId,
      deadlineAt: view.deadlineAt ?? null,
      createdAt: view.createdAt,
      blocking: view.kind === "blocking",
      _ms: Date.parse(view.createdAt),
      _id: view.id,
    }));
  const approvalBinding: CursorBinding = { ...bindingBase, list: "approvals" };
  const approvalPage = pageSorted({
    items: approvals,
    after: input.approvalCursor ? decodeCursor(input.approvalCursor, approvalBinding) : undefined,
    binding: approvalBinding,
    keyOf: (a) => [a._ms, a._id],
    compare: (a, b) => {
      if (a[0] !== b[0]) return (b[0] as number) - (a[0] as number);
      return compareKey([a[1]], [b[1]]);
    },
    limit: LIMITS.attentionDefault,
  });

  const leasesRows = db
    .select()
    .from(environmentLease)
    .where(eq(environmentLease.projectId, projectId))
    .orderBy(asc(environmentLease.environmentId))
    .all() as (typeof environmentLease.$inferSelect)[];
  const pendingMutations = db
    .select()
    .from(leaseMutation)
    .where(and(eq(leaseMutation.projectId, projectId), eq(leaseMutation.state, "pending")))
    .orderBy(asc(leaseMutation.createdAt), asc(leaseMutation.id))
    .all() as (typeof leaseMutation.$inferSelect)[];
  const pendingByEnv = new Map<string, (typeof pendingMutations)[number]>();
  for (const mutation of pendingMutations)
    if (!pendingByEnv.has(mutation.environmentId))
      pendingByEnv.set(mutation.environmentId, mutation);
  const leaseItems: {
    environmentId: string;
    state: (typeof environmentLease.$inferSelect)["state"];
    holderKind: (typeof environmentLease.$inferSelect)["ownerKind"];
    holderInstanceId: string | null;
    holderCrewChatId: string | null;
    generation: number;
    pendingMutation: {
      mutationId: string;
      action: string;
      state: string;
      createdAt: string;
    } | null;
    changedAt: string;
    _id: string;
  }[] = leasesRows
    .filter((lease) => lease.state !== "free" || pendingByEnv.has(lease.environmentId))
    .map((lease) => {
      const pending = pendingByEnv.get(lease.environmentId);
      return {
        environmentId: lease.environmentId,
        state: lease.state,
        holderKind: lease.ownerKind ?? null,
        holderInstanceId: lease.holderInstanceId,
        holderCrewChatId:
          lease.holderCrewChatId && optionalVisibleChatRow(lease.holderCrewChatId, projectId, ctx)
            ? lease.holderCrewChatId
            : null,
        generation: lease.generation,
        pendingMutation: pending
          ? {
              mutationId: pending.id,
              action: pending.action,
              state: pending.state,
              createdAt: pending.createdAt.toISOString(),
            }
          : null,
        changedAt: lease.changedAt.toISOString(),
        _id: lease.environmentId,
      };
    });
  const leaseBinding: CursorBinding = { ...bindingBase, list: "leases" };
  const leasePage = pageSorted({
    items: leaseItems,
    after: input.leaseCursor ? decodeCursor(input.leaseCursor, leaseBinding) : undefined,
    binding: leaseBinding,
    keyOf: (l) => [l.environmentId],
    compare: compareKey,
    limit: LIMITS.attentionDefault,
  });

  const blockerItems: {
    kind: string;
    source: string;
    sourceId: string;
    summary: string;
    recordedAt: string | null;
    _ms: number;
    _id: string;
  }[] = [];
  const blockedRows = visibleDelegations(
    (
      db
        .select({ delegation })
        .from(delegation)
        .where(and(eq(delegation.projectId, projectId), eq(delegation.status, "blocked")))
        .all() as { delegation: typeof delegation.$inferSelect }[]
    ).map(({ delegation }) => delegation),
    projectId,
    ctx,
  );
  for (const d of blockedRows) {
    blockerItems.push({
      kind: "delegation_blocked",
      source: "delegation",
      sourceId: d.id,
      summary: truncate(d.terminalSummary ?? "", LIMITS.detailChars).text,
      recordedAt: d.updatedAt.toISOString(),
      _ms: d.updatedAt.getTime(),
      _id: d.id,
    });
  }
  for (const card of db
    .select()
    .from(approvalCard)
    .where(
      and(
        eq(approvalCard.projectId, projectId),
        eq(approvalCard.kind, "blocking"),
        eq(approvalCard.status, "waiting"),
      ),
    )
    .all()) {
    const chatRow = optionalVisibleChatRow(card.chatId, projectId, ctx);
    if (!chatRow) continue;
    blockerItems.push({
      kind: "approval_blocking",
      source: "approval_card",
      sourceId: card.id,
      summary: truncate(card.title, LIMITS.detailChars).text,
      recordedAt: card.updatedAt.toISOString(),
      _ms: card.updatedAt.getTime(),
      _id: card.id,
    });
  }
  for (const run of db
    .select()
    .from(agentRun)
    .where(and(eq(agentRun.projectId, projectId), inArray(agentRun.status, ["queued", "running"])))
    .all()) {
    if (run.humanRequiredAt === null) continue;
    if (!optionalVisibleChatRow(run.chatId, projectId, ctx)) continue;
    blockerItems.push({
      kind: "run_human_required",
      source: "run",
      sourceId: run.id,
      summary: truncate(run.errorMessage ?? "运行等待 Human 处理", LIMITS.detailChars).text,
      recordedAt: run.humanRequiredAt.toISOString(),
      _ms: run.humanRequiredAt.getTime(),
      _id: run.id,
    });
  }
  const blockerBinding: CursorBinding = { ...bindingBase, list: "blockers" };
  const blockerPage = pageSorted({
    items: blockerItems,
    after: input.blockerCursor ? decodeCursor(input.blockerCursor, blockerBinding) : undefined,
    binding: blockerBinding,
    keyOf: (b) => [b._ms, b._id],
    compare: (a, b) => {
      if (a[0] !== b[0]) return (b[0] as number) - (a[0] as number);
      return compareKey([a[1]], [b[1]]);
    },
    limit: LIMITS.attentionMax,
  });

  const strip = <T extends { _ms?: number; _id?: string }>(obj: T) => {
    const { _ms, _id, ...rest } = obj;
    void _ms;
    void _id;
    return rest;
  };

  return {
    view: "attention",
    projectId,
    observedAt,
    approvals: {
      items: approvalPage.items.map(strip),
      nextCursor: approvalPage.nextCursor,
      hasMore: approvalPage.hasMore,
      truncated: approvalPage.truncated,
    },
    leases: {
      items: leasePage.items.map(strip),
      nextCursor: leasePage.nextCursor,
      hasMore: leasePage.hasMore,
      truncated: leasePage.truncated,
    },
    blockers: {
      items: blockerPage.items.map(strip),
      nextCursor: blockerPage.nextCursor,
      hasMore: blockerPage.hasMore,
      truncated: blockerPage.truncated,
    },
  };
}

export function observeProject(
  projectId: string,
  ctx: ProjectContext,
  input: ObserveInput,
  now: Date,
  liveActivity: (runId: string) => unknown,
): ObserveResponse {
  const observedAt = now.toISOString();
  const humanCtx: ProjectContext = { userId: ctx.userId, requestId: ctx.requestId };
  try {
    if (input.view === "project") return projectView(projectId, humanCtx, input, observedAt);
    if (input.view === "chat")
      return chatView(projectId, humanCtx, input, observedAt, liveActivity);
    if (input.view === "task") return taskView(projectId, humanCtx, input, observedAt);
    return attentionView(projectId, humanCtx, input, observedAt, now);
  } catch (error) {
    if (error instanceof AssistantError) throw error;
    throw new AssistantError("not_found");
  }
}
