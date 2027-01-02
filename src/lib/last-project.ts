/** 最近一次选择的 Project 存在浏览器本地；服务端只验证它是否仍属于当前账号。 */
export const LAST_PROJECT_STORAGE_KEY = "sprout:last-project";

export type ProjectStorage = Pick<Storage, "getItem" | "setItem">;

function browserStorage(): ProjectStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function readLastProjectId(
  storage: ProjectStorage | null = browserStorage(),
): string | null {
  try {
    const value = storage?.getItem(LAST_PROJECT_STORAGE_KEY)?.trim();
    return value ? value : null;
  } catch {
    return null;
  }
}

export function rememberLastProject(
  projectId: string,
  storage: ProjectStorage | null = browserStorage(),
): void {
  try {
    storage?.setItem(LAST_PROJECT_STORAGE_KEY, projectId);
  } catch {
    /* Storage is optional. */
  }
}

/** 只恢复仍属于当前账号的项目；失效或缺失的 ID 回退到 Project 列表。 */
export function resolveLastProjectId(
  projects: readonly { id: string }[],
  savedId: string | null,
): string | null {
  if (!savedId) return null;
  return projects.some((project) => project.id === savedId) ? savedId : null;
}

export type ProjectEntryView = "inbox" | "chats";

/** 进入项目时先检查 Inbox 未读；有未读去 Inbox，否则去 Chats。 */
export function projectEntryView(hasUnreadInbox: boolean): ProjectEntryView {
  return hasUnreadInbox ? "inbox" : "chats";
}
