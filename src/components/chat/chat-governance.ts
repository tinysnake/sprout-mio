import type { ChatKind, ChatOwnerFacts } from "../../contracts/chat";

export function governanceNote(kind: ChatKind, facts: ChatOwnerFacts): string {
  if (kind !== "crew") return "";
  return facts.canChangeMembers
    ? "Crew 由项目小助理负责。"
    : (facts.readOnlyReason ?? "当前身份不能修改成员。");
}
