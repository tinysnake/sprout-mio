import { fail, ok, toAppError, type AppResult } from "../contracts/result";
import type { AssistantActionInput } from "../contracts/assistant-action";
import type { ProjectContext } from "./access";
import { assistantPanel, confirmAssistantProposal, revokeAssistantProposal } from "./assistant";
import {
  rejectAssistantWatchIntent,
  setAssistantInterval,
  setAssistantWatch,
} from "./assistant-observer";

export type AssistantActionData =
  | ReturnType<typeof assistantPanel>
  | ReturnType<typeof confirmAssistantProposal>
  | ReturnType<typeof setAssistantInterval>;

/** 旧助理 Server Function 的共享执行入口；客户端会话由外层 Server Function 解析。 */
export function runAssistantAction(
  input: AssistantActionInput,
  ctx: ProjectContext,
  now = new Date(),
): AppResult<AssistantActionData> {
  try {
    switch (input.action) {
      case "panel":
        return ok(assistantPanel(input.chatId, ctx, now), ctx.requestId);
      case "confirm":
        return ok(
          confirmAssistantProposal(input.proposalId, input.chatId, ctx, now),
          ctx.requestId,
        );
      case "revoke":
        return ok(revokeAssistantProposal(input.proposalId, input.chatId, ctx), ctx.requestId);
      case "watch":
        return ok(
          setAssistantWatch(
            input.chatId,
            input.targetProjectId,
            input.targetChatId,
            input.active,
            ctx,
            now,
            input.intervalSeconds,
            input.eventId,
          ),
          ctx.requestId,
        );
      case "reject_watch":
        return ok(rejectAssistantWatchIntent(input.chatId, input.eventId, ctx, now), ctx.requestId);
      case "interval":
        return ok(setAssistantInterval(input.chatId, input.intervalSeconds, ctx), ctx.requestId);
    }
  } catch (error) {
    return fail(toAppError(error, ctx.requestId));
  }
}
