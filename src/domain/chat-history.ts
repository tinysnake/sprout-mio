import { eq } from "drizzle-orm";
import { db } from "../db";
import { chat } from "../db/schema";

/** 新写入的消息/运行属于 Chat 当前历史版本；清除历史后旧版本永久不可见于 Chat 表面。 */
export function currentHistoryRevision(chatId: string): number {
  const row = db
    .select({ historyRevision: chat.historyRevision })
    .from(chat)
    .where(eq(chat.id, chatId))
    .get();
  return row?.historyRevision ?? 0;
}
