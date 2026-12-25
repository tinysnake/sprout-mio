import type { ChatKind, ChatOwnerFacts } from "../../contracts/chat";

export function governanceNote(kind: ChatKind, facts: ChatOwnerFacts): string {
  if (kind !== "crew") return "";
  if (!facts.canChangeMembers)
    return `${facts.readOnlyReason ?? "当前身份不能修改成员与 lead"}。Agent 不参与治理。`;
  return facts.canChangeLead
    ? "lead 变更需要当前 Human owner。Agent 不参与治理。"
    : "当前身份不能变更 lead。Agent 不参与治理。";
}
