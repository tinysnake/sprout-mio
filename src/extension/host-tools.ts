/**
 * 宿主只读工具面。
 *
 * 这里只列工具名，不负责注册。runner 用它构造 allowlist，测试用它守住
 * 「没有租约也不能出现 host bash/edit/write」这条边界。
 */
export const HOST_CORE_TOOLS = [
  "read",
  "grep",
  "find",
  "ls",
  "current_time",
  "sleep",
  "git_read",
  "codemode",
  "tool_search",
] as const;
