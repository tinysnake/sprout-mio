import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { z } from "zod";
import {
  addCrewMemberInput,
  archiveCrewInput,
  chatIdInput,
  clearChatTitleInput,
  createCrewInput,
  createThreadInput,
  readChatInput,
  createDirectChatInput,
  listMessagesInput,
  removeCrewMemberInput,
  sendMessageInput,
  setCrewLeadInput,
  setCrewModeInput,
  setCrewRulesInput,
  updateChatTitleInput,
} from "../../contracts/chat";
import type {
  AgentInstance,
  Chat,
  ChatMember,
  ChatResult,
  ChatDetail,
  ChatSession,
  Message,
  MessageWindow,
} from "../../contracts/chat";
import { listChatUnreadInput, markChatReadInput } from "../../contracts/chat-read";
import type { ChatUnreadItem, MarkChatReadResult } from "../../contracts/chat-read";
import { fieldErrorsFrom, projectIdInput } from "../../contracts/project";
import { fail, ok, toAppError } from "../../contracts/result";
import type { ProjectContext } from "../../domain/access";
import type { ChatActor } from "../../domain/chat-actor";
import type { DiagnosticInput } from "../diagnostics";
import { getRequestContext } from "../request-context";
import { toDomainAppError } from "./domain-errors";

const sendMessageRequest = z.object({
  ...chatIdInput.shape,
  body: sendMessageInput.shape.body,
});

/** 认证与领域模块只在服务端加载，客户端经 RPC 存根调用，不把 SQLite 带进浏览器。 */
async function serverDeps() {
  const [session, chat, chatRead, chatSession, thread, skills] = await Promise.all([
    import("../session"),
    import("../../domain/chat"),
    import("../../domain/chat-read"),
    import("../../domain/chat-session"),
    import("../../domain/thread"),
    import("../pi-host/skills"),
  ]);
  return {
    requireSession: session.requireSession,
    ...chat,
    ...chatRead,
    ...chatSession,
    ...thread,
    ...skills,
  };
}
type ServerDeps = Awaited<ReturnType<typeof serverDeps>>;
type DiagnosticRecorder = (input: DiagnosticInput) => boolean;

async function failure(
  error: unknown,
  requestId: string,
  recordDiagnostic: DiagnosticRecorder | undefined,
): Promise<ChatResult<never>> {
  const mapped = await toDomainAppError(error, requestId);
  if (mapped) return fail(mapped);
  console.error("[chat] 请求失败", { requestId, error });
  recordDiagnostic?.({
    level: "error",
    event: "chat.request_failed",
    requestId,
    message: "Chat 请求失败",
    data: { code: "internal" },
  });
  return fail({ code: "internal", message: "内部错误", requestId });
}

async function chatBoundary<T>(
  headers: Headers,
  requestId: string,
  operation: (deps: ServerDeps, context: ProjectContext) => ChatResult<T> | Promise<ChatResult<T>>,
): Promise<ChatResult<T>> {
  let deps: ServerDeps | undefined;
  let recordDiagnostic: DiagnosticRecorder | undefined;
  try {
    ({ recordDiagnostic } = await import("../diagnostics"));
    deps = await serverDeps();
    const session = await deps.requireSession(headers, requestId);
    if (!session.ok) return session;
    return await operation(deps, { userId: session.data.userId, requestId });
  } catch (error) {
    return failure(error, requestId, recordDiagnostic);
  }
}

function invalidInput(error: z.ZodError, requestId: string): ChatResult<never> {
  return { ...fail(toAppError(error, requestId)), fieldErrors: fieldErrorsFrom(error) };
}

/**
 * 页面请求只可能是 Human。行动者从认证会话构造，Agent 身份永远不从浏览器来；
 * 治理能力判定在领域层按 `ChatActor` 的身份分支做，边界不自行判权限。
 */
function humanActor(context: ProjectContext): ChatActor {
  return { kind: "human", userId: context.userId, ctx: context };
}

export async function createDirectChatBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<ChatDetail>> {
  return chatBoundary<ChatDetail>(headers, requestId, (deps, context) => {
    const parsed = createDirectChatInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(
      deps.createDirectChat(parsed.data.projectId, parsed.data.agentProfileId, context),
      requestId,
    );
  });
}

export async function listChatsBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<Chat[]>> {
  return chatBoundary<Chat[]>(headers, requestId, (deps, context) => {
    const parsed = projectIdInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(deps.listChats(parsed.data.projectId, context), requestId);
  });
}

export async function getChatBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<Chat>> {
  return chatBoundary<Chat>(headers, requestId, (deps, context) => {
    const parsed = chatIdInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(deps.getChat(parsed.data.chatId, context), requestId);
  });
}

export async function listChatMembersBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<ChatMember[]>> {
  return chatBoundary<ChatMember[]>(headers, requestId, (deps, context) => {
    const parsed = chatIdInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(deps.listChatMembers(parsed.data.chatId, context), requestId);
  });
}

export async function listInstancesForChatBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<AgentInstance[]>> {
  return chatBoundary<AgentInstance[]>(headers, requestId, (deps, context) => {
    const parsed = chatIdInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(deps.listInstancesForChat(parsed.data.chatId, context), requestId);
  });
}

export async function listMessagesBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<MessageWindow>> {
  return chatBoundary<MessageWindow>(headers, requestId, (deps, context) => {
    const parsed = listMessagesInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(
      deps.listMessageWindow(parsed.data.chatId, context, {
        before: parsed.data.before,
        after: parsed.data.after,
        limit: parsed.data.limit,
      }),
      requestId,
    );
  });
}

export async function listChatUnreadBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<ChatUnreadItem[]>> {
  return chatBoundary<ChatUnreadItem[]>(headers, requestId, (deps, context) => {
    const parsed = listChatUnreadInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(deps.listChatUnread(parsed.data.projectId, context), requestId);
  });
}

export async function markChatReadBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<MarkChatReadResult>> {
  return chatBoundary<MarkChatReadResult>(headers, requestId, (deps, context) => {
    const parsed = markChatReadInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(deps.markChatRead(parsed.data.chatId, parsed.data.messageId, context), requestId);
  });
}

/** 页面只发送 human 消息，sender 从认证会话构造，不接受浏览器传入的身份。 */ export async function sendMessageBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<Message>> {
  return chatBoundary<Message>(headers, requestId, (deps, context) => {
    const parsed = sendMessageRequest.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(
      deps.sendMessage(
        parsed.data.chatId,
        {
          senderKind: "human",
          senderId: context.userId,
          body: parsed.data.body,
        },
        context,
      ),
      requestId,
    );
  });
}

export async function createThreadBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<ChatDetail>> {
  return chatBoundary<ChatDetail>(headers, requestId, (deps, context) => {
    const parsed = createThreadInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(deps.createThread(parsed.data, context), requestId);
  });
}

export async function readChatBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<MessageWindow>> {
  return chatBoundary<MessageWindow>(headers, requestId, (deps, context) => {
    const parsed = readChatInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(deps.readChat(parsed.data, context), requestId);
  });
}

export const createThreadFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    createThreadBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const readChatFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    readChatBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const createDirectChatFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    createDirectChatBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

/**
 * 会话读模型：一个会话可以返回多个分身与它们各自的活跃 run；返回形状按 kind 分形
 * （DM 与改造前的 ChatDetail 一致）。页面不必再自己拼 chat / members / instances 三次请求。
 */
export async function getChatSessionBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<ChatSession>> {
  return chatBoundary<ChatSession>(headers, requestId, (deps, context) => {
    const parsed = chatIdInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(deps.getChatSession(parsed.data.chatId, context), requestId);
  });
}

export const getChatSessionFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    getChatSessionBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

/** 重命名标题：归属、字段边界与写入都在服务端完成，UI 不自查权限。 */
export async function updateChatTitleBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<Chat>> {
  return chatBoundary<Chat>(headers, requestId, (deps, context) => {
    const parsed = updateChatTitleInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(
      deps.updateChatTitle(parsed.data.chatId, parsed.data.title, humanActor(context)),
      requestId,
    );
  });
}

/** 恢复默认标题：把 title 置空，展示回到参与分身名。 */
export async function clearChatTitleBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<Chat>> {
  return chatBoundary<Chat>(headers, requestId, (deps, context) => {
    const parsed = clearChatTitleInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(deps.clearChatTitle(parsed.data.chatId, humanActor(context)), requestId);
  });
}

export const listChatsFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    listChatsBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const getChatFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    getChatBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const listChatMembersFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    listChatMembersBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const listInstancesForChatFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    listInstancesForChatBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const listMessagesFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    listMessagesBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const listChatUnreadFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    listChatUnreadBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const markChatReadFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    markChatReadBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const listChatSkillsFn = createServerFn({ method: "GET" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    chatBoundary<import("../../contracts/skill").ChatSkillChoices>(
      getRequestHeaders(),
      getRequestContext().requestId,
      async (deps, ctx) => {
        const input = chatIdInput.parse(data);
        return ok(await deps.listChatSkillChoices(input.chatId, ctx), ctx.requestId);
      },
    ),
  );

export const sendMessageFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    sendMessageBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const updateChatTitleFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    updateChatTitleBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const clearChatTitleFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    clearChatTitleBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

/** 加 Crew 成员：成员资格与 Agent 属本项目由领域层核对，Agent 行动者回 forbidden。 */
export async function addCrewMemberBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<Chat>> {
  return chatBoundary<Chat>(headers, requestId, (deps, context) => {
    const parsed = addCrewMemberInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(
      deps.addCrewMember(
        parsed.data.chatId,
        parsed.data.member,
        parsed.data.expectedRevision,
        humanActor(context),
      ),
      requestId,
    );
  });
}

export async function removeCrewMemberBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<Chat>> {
  return chatBoundary<Chat>(headers, requestId, (deps, context) => {
    const parsed = removeCrewMemberInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(
      deps.removeCrewMember(
        parsed.data.chatId,
        parsed.data.member,
        parsed.data.expectedRevision,
        humanActor(context),
      ),
      requestId,
    );
  });
}

/** 改任 lead：过期版本一律 conflict，新 lead 必须是当前有效 Agent 成员。 */
export async function setCrewLeadBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<Chat>> {
  return chatBoundary<Chat>(headers, requestId, (deps, context) => {
    const parsed = setCrewLeadInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(
      deps.setCrewLead(
        parsed.data.chatId,
        parsed.data.leadProfileId,
        parsed.data.expectedRevision,
        humanActor(context),
      ),
      requestId,
    );
  });
}

export const addCrewMemberFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    addCrewMemberBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const removeCrewMemberFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    removeCrewMemberBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export async function setCrewModeBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<Chat>> {
  return chatBoundary<Chat>(headers, requestId, (deps, context) => {
    const parsed = setCrewModeInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    const updated = deps.setCrewMode(
      parsed.data.chatId,
      parsed.data.mode,
      parsed.data.expectedRevision,
      humanActor(context),
    );
    if (parsed.data.mode === "stopped")
      void import("../../domain/delegation").then((mod) =>
        mod.cancelCrewDelegations(parsed.data.chatId, "Crew 已停止", context),
      );
    return ok(updated, requestId);
  });
}

export const setCrewModeFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    setCrewModeBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

/** 写 Crew 规则：只有 Human owner 可调用，CAS 过期版本返回 conflict。 */
export async function setCrewRulesBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<Chat>> {
  return chatBoundary<Chat>(headers, requestId, (deps, context) => {
    const parsed = setCrewRulesInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(
      deps.setCrewRules(
        parsed.data.chatId,
        parsed.data.rules,
        parsed.data.expectedRevision,
        humanActor(context),
      ),
      requestId,
    );
  });
}

export const setCrewRulesFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    setCrewRulesBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const setCrewLeadFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    setCrewLeadBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

/** 新建 Crew：创建者判定、lead 资格与建群写入都在领域层一次完成。 */
export async function createCrewBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<Chat>> {
  return chatBoundary<Chat>(headers, requestId, (deps, context) => {
    const parsed = createCrewInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(deps.createCrew(parsed.data, context), requestId);
  });
}

/** 归档 Crew：阻塞（活动 run / 未结委派 / 资源责任）由领域层以结构化错误透出。 */
export async function archiveCrewBoundary(
  raw: unknown,
  headers: Headers,
  requestId: string,
): Promise<ChatResult<Chat>> {
  return chatBoundary<Chat>(headers, requestId, (deps, context) => {
    const parsed = archiveCrewInput.safeParse(raw);
    if (!parsed.success) return invalidInput(parsed.error, requestId);
    return ok(deps.archiveCrew(parsed.data.chatId, context), requestId);
  });
}

export const createCrewFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    createCrewBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );

export const archiveCrewFn = createServerFn({ method: "POST" })
  .validator((input: unknown) => input)
  .handler(async ({ data }) =>
    archiveCrewBoundary(data, getRequestHeaders(), getRequestContext().requestId),
  );
