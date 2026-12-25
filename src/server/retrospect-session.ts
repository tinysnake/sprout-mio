import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { config } from "../lib/config";
import { RetrospectError, retrospect } from "../domain/retrospect";
import {
  retrospectInputSchema,
  type RetrospectInput,
  type RetrospectResponse,
} from "../contracts/retrospect";

/**
 * 按真实 session 目录 + 文件头里的 session ID 定位目标 JSONL。输入只当作 ID 校验，
 * 不参与任何路径拼接；不跟随指向会话目录之外的符号链接，保证只能读该 session 自己的文件。
 */
function findSessionFile(sessionId: string): string {
  const root = config.SPROUT_PI_DATA_DIR;
  let instances: string[];
  try {
    instances = readdirSync(root);
  } catch {
    throw new RetrospectError("not_found", `session 不存在：${sessionId}`);
  }
  for (const instance of instances) {
    if (instance === "projects" || instance.startsWith(".")) continue;
    const sessionsDir = join(root, instance, "sessions");
    let realDir: string;
    try {
      const stat = lstatSync(join(root, instance));
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      realDir = realpathSync(sessionsDir);
      if (!statSync(realDir).isDirectory()) continue;
    } catch {
      continue;
    }
    let files: string[];
    try {
      files = readdirSync(realDir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith(".jsonl")) continue;
      const candidate = join(realDir, file);
      let realFile: string;
      try {
        realFile = realpathSync(candidate);
        if (!realFile.startsWith(realDir + sep)) continue;
        const stat = statSync(realFile);
        if (!stat.isFile()) continue;
      } catch {
        continue;
      }
      let content: string;
      try {
        content = readFileSync(realFile, "utf8");
      } catch {
        continue;
      }
      const firstLine = content.split("\n", 1)[0]?.trim();
      if (!firstLine) continue;
      try {
        const header: unknown = JSON.parse(firstLine);
        if (
          header &&
          typeof header === "object" &&
          !Array.isArray(header) &&
          (header as { type?: unknown }).type === "session" &&
          (header as { id?: unknown }).id === sessionId
        )
          return content;
      } catch {
        // 头部不可读的损坏文件不认作目标 session。
      }
    }
  }
  throw new RetrospectError("not_found", `session 不存在：${sessionId}`);
}

/** 服务端执行一次回查：先校验共享输入 schema，再定位并解析目标 session。 */
export function retrospectSession(
  input: Omit<RetrospectInput, "sessionId"> & { sessionId: string; projectId?: string },
): RetrospectResponse {
  const { projectId: _projectId, ...query } = input;
  const parsed = retrospectInputSchema.safeParse(query);
  if (!parsed.success)
    throw new RetrospectError("validation_failed", "sprout_retrospect 参数无效");
  const content = findSessionFile(parsed.data.sessionId);
  if (!content.trim())
    throw new RetrospectError("not_found", `session 无内容：${parsed.data.sessionId}`);
  return retrospect(content, parsed.data);
}
