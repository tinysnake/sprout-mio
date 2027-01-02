export type ChatSideSkill = Readonly<{
  name: string;
  description: string;
  disableModelInvocation: boolean;
}>;

const xml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/**
 * Chat-side skill catalog section. Only visible skills enter the system prompt;
 * hidden skills can only be reached through a Human-invoked token.
 */
export function composeChatSideSkillsPrompt(skills: readonly ChatSideSkill[]): string {
  const visible = skills
    .filter((skill) => !skill.disableModelInvocation)
    .sort((left, right) => left.name.localeCompare(right.name));
  if (!visible.length) return "";
  const lines = [
    "技能使用：",
    "- 下面只列出当前 Project 可用的技能名称与描述；任务匹配某个技能描述时，调用 sprout_load_skill({name}) 读取完整指令后再按它处理。",
    "- Human 在消息里点名的隐藏技能不在下面列出，但同样可以用 sprout_load_skill({name}) 加载。",
    "<available_skills>",
  ];
  for (const skill of visible) {
    lines.push("  <skill>");
    lines.push(`    <name>${xml(skill.name)}</name>`);
    lines.push(`    <description>${xml(skill.description)}</description>`);
    lines.push("  </skill>");
  }
  lines.push("</available_skills>");
  return lines.join("\n");
}
