export const SKILL_NAME_MAX_LENGTH = 64;
export const SKILL_DESCRIPTION_MAX_LENGTH = 1024;
export const SKILL_FILE_MAX_BYTES = 256 * 1024;

const SKILL_NAME_PATTERN = /^[a-z0-9-]+$/;

export function validateSkillName(name: string): string | undefined {
  if (name.length > SKILL_NAME_MAX_LENGTH) return `name 超过 ${SKILL_NAME_MAX_LENGTH} 个字符`;
  if (!SKILL_NAME_PATTERN.test(name)) return "name 只能包含小写字母、数字和连字符";
  if (name.startsWith("-") || name.endsWith("-")) return "name 不能以连字符开头或结尾";
  if (name.includes("--")) return "name 不能包含连续连字符";
  return undefined;
}

export type SkillManifest = { name: string; description: string };
export type SkillSpecResult =
  | { ok: true; manifest: SkillManifest }
  | { ok: false; message: string };

function parseScalar(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === "string") return parsed;
    } catch {}
    return value.slice(1, -1);
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  return value;
}

function parseFrontmatterFields(yaml: string): Record<string, string> {
  const lines = yaml.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
  const fields: Record<string, string> = {};
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const match = /^([A-Za-z0-9_-]+):(?:\s*(.*))?$/.exec(line);
    if (!match) continue;
    const key = match[1]!;
    const rest = (match[2] ?? "").trim();
    if (rest.startsWith("|") || rest.startsWith(">")) {
      const folded = rest.startsWith(">");
      const blockLines: string[] = [];
      while (index + 1 < lines.length) {
        const next = lines[index + 1]!;
        if (next.trim() !== "" && !next.startsWith(" ") && !next.startsWith("\t")) break;
        index += 1;
        blockLines.push(next);
      }
      const nonEmpty = blockLines.filter((item) => item.trim() !== "");
      const indent = nonEmpty.length
        ? Math.min(...nonEmpty.map((item) => item.length - item.trimStart().length))
        : 0;
      const unindented = blockLines.map((item) =>
        item.length >= indent ? item.slice(indent) : item.trimStart(),
      );
      let value: string;
      if (folded) {
        const parts: string[] = [];
        let paragraph: string[] = [];
        const flush = () => {
          if (paragraph.length) parts.push(paragraph.join(" "));
          paragraph = [];
        };
        for (const item of unindented) {
          if (item.trim() === "") {
            flush();
            parts.push("");
          } else paragraph.push(item.trim());
        }
        flush();
        value = parts.join("\n");
      } else value = unindented.join("\n");
      fields[key] = value.trim();
      continue;
    }
    if (rest === "") {
      const continuation: string[] = [];
      while (index + 1 < lines.length) {
        const next = lines[index + 1]!;
        if (next.trim() === "") {
          index += 1;
          continue;
        }
        if (!next.startsWith(" ") && !next.startsWith("\t")) break;
        index += 1;
        continuation.push(next.trim());
      }
      fields[key] = continuation.join(" ");
      continue;
    }
    fields[key] = parseScalar(rest);
  }
  return fields;
}

/** 验证 SKILL.md 是否符合 Agent Skills 规范（与 Pi SDK 的加载规则一致）。 */
export function validateSkillMarkdown(
  content: string,
  options: { fallbackName?: string } = {},
): SkillSpecResult {
  if (Buffer.byteLength(content, "utf8") > SKILL_FILE_MAX_BYTES) {
    return { ok: false, message: "SKILL.md 文件过大（最多 256KB）" };
  }
  const normalized = content
    .replace(/^\uFEFF/, "")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n");
  if (!normalized.startsWith("---")) {
    return { ok: false, message: "SKILL.md 缺少 frontmatter（--- 块）" };
  }
  const end = normalized.indexOf("\n---", 3);
  if (end === -1) return { ok: false, message: "SKILL.md 的 frontmatter 没有结束标记" };
  const fields = parseFrontmatterFields(normalized.slice(4, end));
  const name = (fields.name ?? "").trim() || (options.fallbackName ?? "").trim();
  if (!name) return { ok: false, message: "SKILL.md 缺少 name" };
  const nameError = validateSkillName(name);
  if (nameError) return { ok: false, message: nameError };
  const description = (fields.description ?? "").trim();
  if (!description) return { ok: false, message: "SKILL.md 缺少 description" };
  if (description.length > SKILL_DESCRIPTION_MAX_LENGTH) {
    return { ok: false, message: `description 超过 ${SKILL_DESCRIPTION_MAX_LENGTH} 个字符` };
  }
  return { ok: true, manifest: { name, description } };
}
