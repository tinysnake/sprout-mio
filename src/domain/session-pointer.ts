import { and, eq, isNotNull } from "drizzle-orm";
import type { AgentSide } from "../contracts/agent-execution";
import type { SessionHandoff } from "../contracts/session-continuity";
import { db, sqlite } from "../db";
import { agentSessionPointer } from "../db/schema";

export type SessionPointerRow = typeof agentSessionPointer.$inferSelect;

export function readSessionPointer(
  instanceId: string,
  side: AgentSide,
): SessionPointerRow | undefined {
  return db
    .select()
    .from(agentSessionPointer)
    .where(and(eq(agentSessionPointer.instanceId, instanceId), eq(agentSessionPointer.side, side)))
    .get();
}

/** 读取当前 session 的唯一真值；首次见到的实例按默认 session 初始化。 */
export function ensureSessionPointer(input: {
  instanceId: string;
  side: AgentSide;
  chatId: string;
  projectId: string;
  sessionId?: string;
  now?: number;
}): SessionPointerRow {
  const existing = readSessionPointer(input.instanceId, input.side);
  if (existing) return existing;
  const now = input.now ?? Date.now();
  return (
    db
      .insert(agentSessionPointer)
      .values({
        instanceId: input.instanceId,
        side: input.side,
        chatId: input.chatId,
        projectId: input.projectId,
        sessionId: input.sessionId ?? `${input.instanceId}-${input.side}`,
        previousSessionId: null,
        pendingHandoff: null,
        pendingHandoffSummaryId: null,
        updatedAt: new Date(now),
      })
      .onConflictDoNothing()
      .returning()
      .get() ?? readSessionPointer(input.instanceId, input.side)!
  );
}

/** 切换到新 session。传入 expectedSessionId 时必须仍指向旧 session，避免并发覆盖。 */
export function moveSessionPointer(input: {
  instanceId: string;
  side: AgentSide;
  chatId: string;
  projectId: string;
  previousSessionId: string | null;
  sessionId: string;
  pendingHandoff?: SessionHandoff | null;
  pendingHandoffSummaryId?: string | null;
  now: number;
  expectedSessionId?: string;
}): SessionPointerRow {
  const now = input.now;
  return sqlite.transaction(() => {
    const current = ensureSessionPointer({
      instanceId: input.instanceId,
      side: input.side,
      chatId: input.chatId,
      projectId: input.projectId,
      sessionId: input.previousSessionId ?? input.sessionId,
      now,
    });
    if (input.expectedSessionId !== undefined && current.sessionId !== input.expectedSessionId) {
      throw new SessionPointerConflictError(current.sessionId, input.expectedSessionId);
    }
    db.update(agentSessionPointer)
      .set({
        sessionId: input.sessionId,
        previousSessionId:
          input.previousSessionId && input.previousSessionId !== input.sessionId
            ? input.previousSessionId
            : null,
        pendingHandoff: input.pendingHandoff ?? null,
        pendingHandoffSummaryId: input.pendingHandoffSummaryId ?? null,
        updatedAt: new Date(now),
      })
      .where(
        and(
          eq(agentSessionPointer.instanceId, input.instanceId),
          eq(agentSessionPointer.side, input.side),
        ),
      )
      .run();
    return readSessionPointer(input.instanceId, input.side)!;
  })();
}

export class SessionPointerConflictError extends Error {
  constructor(
    readonly actualSessionId: string,
    readonly expectedSessionId: string,
  ) {
    super("当前 session 已变化");
    this.name = "SessionPointerConflictError";
  }
}

/** 清空待交接材料；仅当仍指向同一 session 时生效，保证只被首次 Run 消费一次。 */
export function consumePendingHandoff(input: {
  instanceId: string;
  side: AgentSide;
  sessionId: string;
  now: number;
}): boolean {
  const result = db
    .update(agentSessionPointer)
    .set({ pendingHandoff: null, pendingHandoffSummaryId: null, updatedAt: new Date(input.now) })
    .where(
      and(
        eq(agentSessionPointer.instanceId, input.instanceId),
        eq(agentSessionPointer.side, input.side),
        eq(agentSessionPointer.sessionId, input.sessionId),
        isNotNull(agentSessionPointer.pendingHandoff),
      ),
    )
    .run();
  return result.changes > 0;
}
