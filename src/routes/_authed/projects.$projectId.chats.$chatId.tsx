import { Outlet, createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { runIdSchema } from "../../contracts/agent-run";
import type { ChatDetailLoaderData } from "../../components/chat/chat-loader";
import { getAgentProfileFn } from "../../server/functions/agent";
import {
  getChatRunFn,
  getChatRunStateFn,
  listChatRunActivitiesFn,
} from "../../server/functions/agent-run";
import { getChatInfoFn, readTurnContextFn } from "../../server/functions/info-hub";
import {
  getChatSessionFn,
  listChatMembersFn,
  listMessagesFn,
  listChatSkillsFn,
} from "../../server/functions/chat";
import { listChildSessionsFn } from "../../server/functions/child-sessions";
import { getCollabSummaryFn, listSystemEventsFn } from "../../server/functions/collab";
import { headTitle, projectPageTitle, routeLoaderData } from "../../lib/page-title";
import { sessionDisplayTitle } from "../../components/chat/chat-session-display";

/** Project 上下文从 URL 推导：chat 不属于 URL 中的 projectId 时按 not_found 呈现。 */
export const Route = createFileRoute("/_authed/projects/$projectId/chats/$chatId")({
  validateSearch: z.object({
    run: runIdSchema.optional().catch(undefined),
    event: z.string().min(1).optional().catch(undefined),
    from: z.string().min(1).optional().catch(undefined),
    inboxCard: z.string().min(1).optional().catch(undefined),
  }),
  loaderDeps: ({ search }) => ({ run: search.run }),
  loader: async ({ params, deps }): Promise<ChatDetailLoaderData> => {
    const session = await getChatSessionFn({ data: { chatId: params.chatId } });
    if (!session.ok) return { ok: false, error: session.error };
    if (session.data.chat.projectId !== params.projectId)
      return {
        ok: false,
        error: { code: "not_found", message: "对象不存在", requestId: session.requestId },
      };
    const childSessions =
      session.data.chat.kind === "thread"
        ? undefined
        : await listChildSessionsFn({
            data: { projectId: params.projectId, chatId: params.chatId },
          });
    const collabSummary =
      session.data.chat.kind === "collab"
        ? await getCollabSummaryFn({
            data: { projectId: params.projectId, collabChatId: params.chatId },
          })
        : undefined;
    const systemEvents =
      session.data.chat.kind === "collab" && session.data.chat.collabKind === "system"
        ? await listSystemEventsFn({ data: { projectId: params.projectId } })
        : undefined;
    const [members, messages, info, runState, runActivities, skills, selectedRun] =
      await Promise.all([
        listChatMembersFn({ data: { chatId: params.chatId } }),
        listMessagesFn({ data: { chatId: params.chatId } }),
        getChatInfoFn({ data: { chatId: params.chatId } }),
        getChatRunStateFn({ data: { chatId: params.chatId } }),
        listChatRunActivitiesFn({ data: { chatId: params.chatId } }),
        listChatSkillsFn({ data: { chatId: params.chatId } }),
        deps.run ? getChatRunFn({ data: { chatId: params.chatId, runId: deps.run } }) : null,
      ]);
    // Human 诊断按明确 runId 读持久化快照：优先活动 run，否则取这条 Chat 最近一条 run。
    // 不查「Chat 的第一个分身」来造快照；没有 run 就传 null，让页面显示「还没有本轮上下文快照」。
    const snapshotRun = runState.ok
      ? (runState.data.active[0] ?? runState.data.latest ?? undefined)
      : undefined;
    const turnContext = snapshotRun
      ? await readTurnContextFn({ data: { projectId: params.projectId, runId: snapshotRun.id } })
      : null;
    const agentProfileId =
      session.data.kind === "dm"
        ? session.data.instance.agentProfileId
        : session.data.instances[0]?.agentProfileId;
    const profile = agentProfileId ? await getAgentProfileFn({ data: { agentProfileId } }) : null;
    return {
      ok: true,
      session: session.data,
      members,
      messages,
      profile,
      info,
      turnContext,
      runState,
      selectedRun,
      runActivities,
      childSessions,
      skills,
      ...(collabSummary ? { collabSummary } : {}),
      ...(systemEvents ? { systemEvents } : {}),
    };
  },
  head: ({ matches }) => {
    const loaderData = routeLoaderData<ChatDetailLoaderData>(
      matches,
      "/_authed/projects/$projectId/chats/$chatId",
    );
    if (!loaderData?.ok) return headTitle(projectPageTitle("Chat", matches));
    const title = sessionDisplayTitle(
      loaderData.session,
      loaderData.info.ok ? loaderData.info.data : undefined,
    );
    return headTitle(projectPageTitle(title, matches));
  },
  pendingComponent: ChatDetailPending,
  component: Outlet,
});

function ChatDetailPending() {
  return (
    <div
      data-testid="chat-loading"
      aria-busy="true"
      className="flex min-h-0 flex-1 flex-col gap-3 p-6"
    >
      <p className="text-xs text-muted-foreground">正在加载消息…</p>
      <p className="text-xs text-muted-foreground">正在读取活动状态…</p>
    </div>
  );
}
