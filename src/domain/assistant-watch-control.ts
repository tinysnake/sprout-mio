import { and, desc, eq, isNull } from "drizzle-orm";
import { db, sqlite } from "../db";
import { assistantWatch, chat } from "../db/schema";
import type { WatchInput } from "../contracts/assistant";
import type { WatchResponse } from "../contracts/assistant-response";
import { ID_PREFIXES, newId } from "../contracts/ids";
import { AssistantError } from "./assistant-errors";
import { getChat } from "./chat";
import { enrollExistingWatch, rescheduleWatch, resolveWatchIntents } from "./assistant-interest";
import type { ProjectContext } from "./access";

type WatchSource = {
  current: { id: string; projectId: string };
  profile: { chatSideAssistant: boolean };
  userId: string;
};

export function applyAssistantWatch(
  source: WatchSource,
  input: WatchInput,
  now = new Date(),
): WatchResponse {
  if (!source.profile.chatSideAssistant) throw new AssistantError("not_found");
  const humanCtx: ProjectContext = { userId: source.userId, requestId: "assistant-watch" };
  const projectId = source.current.projectId;
  const targetRow = db.select().from(chat).where(eq(chat.id, input.chatId)).get();
  if (!targetRow || targetRow.projectId !== projectId) throw new AssistantError("not_found");
  let target: ReturnType<typeof getChat>;
  try {
    target = getChat(input.chatId, humanCtx);
  } catch {
    throw new AssistantError("not_found");
  }
  if (target.projectId !== projectId) throw new AssistantError("not_found");

  return sqlite
    .transaction(() => {
      const current = db
        .select()
        .from(assistantWatch)
        .where(
          and(
            eq(assistantWatch.assistantChatId, source.current.id),
            eq(assistantWatch.targetProjectId, projectId),
            eq(assistantWatch.targetChatId, input.chatId),
            eq(assistantWatch.consentedBy, source.userId),
            isNull(assistantWatch.revokedAt),
          ),
        )
        .get();
      if (input.active === false) {
        if (current)
          db.update(assistantWatch)
            .set({ revokedAt: now })
            .where(eq(assistantWatch.id, current.id))
            .run();
        resolveWatchIntents(source.current.id, projectId, input.chatId, now);
        let intervalSeconds = current?.intervalSeconds;
        if (intervalSeconds === undefined) {
          const previous = db
            .select({ intervalSeconds: assistantWatch.intervalSeconds })
            .from(assistantWatch)
            .where(
              and(
                eq(assistantWatch.assistantChatId, source.current.id),
                eq(assistantWatch.targetProjectId, projectId),
                eq(assistantWatch.targetChatId, input.chatId),
              ),
            )
            .orderBy(desc(assistantWatch.consentedAt))
            .get();
          intervalSeconds = previous?.intervalSeconds ?? 300;
        }
        return {
          action: "stopped",
          projectId,
          target: { chatId: target.id, kind: target.kind, title: target.title ?? null },
          active: false,
          intervalSeconds,
        };
      }
      if (target.archivedAt) throw new AssistantError("not_found");
      if (current) {
        const intervalSeconds = input.intervalSeconds ?? current.intervalSeconds;
        if (intervalSeconds !== current.intervalSeconds) {
          db.update(assistantWatch)
            .set({ intervalSeconds })
            .where(eq(assistantWatch.id, current.id))
            .run();
          rescheduleWatch({ ...current, intervalSeconds }, now);
        }
        return {
          action: "updated",
          projectId,
          target: { chatId: target.id, kind: target.kind, title: target.title ?? null },
          active: true,
          intervalSeconds,
        };
      }
      const intervalSeconds = input.intervalSeconds ?? 300;
      const watch = {
        id: newId(ID_PREFIXES.message),
        assistantChatId: source.current.id,
        targetProjectId: projectId,
        targetChatId: input.chatId,
        consentedBy: source.userId,
        consentedAt: now,
        intervalSeconds,
      };
      db.insert(assistantWatch).values(watch).run();
      enrollExistingWatch({ ...watch, revokedAt: null }, now);
      rescheduleWatch({ ...watch, revokedAt: null }, now);
      resolveWatchIntents(source.current.id, projectId, input.chatId, now);
      return {
        action: "enabled",
        projectId,
        target: { chatId: target.id, kind: target.kind, title: target.title ?? null },
        active: true,
        intervalSeconds,
      };
    })
    .immediate();
}
