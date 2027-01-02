import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { projectSkillsListSchema, type ProjectSkillsList } from "../../contracts/project-skills";
import {
  skillOptionSchema,
  type ChatSkillChoices,
  type InheritedResources,
} from "../../contracts/skill";
import { getProjectRepoState, projectHostWorkspace } from "../../domain/repository";
import { getProjectProfile } from "../../domain/project-config";
import {
  confirmedProjectExtensionSources,
  resolveProjectExtensionSkillPaths,
} from "../../domain/project-extension";
import { getChat } from "../../domain/chat";
import type { ProjectContext } from "../../domain/access";
import { projectPiProfileDirectory } from "../../lib/pi-instance-path";

export type SkillSourceKind = "project" | "workspace" | "global";

const definitionSchema = z.object({
  source: z.enum(["project", "workspace", "global"]),
  overridesGlobal: z.boolean(),
  option: skillOptionSchema,
  disableModelInvocation: z.boolean(),
  filePath: z.string(),
  contentHash: z.string(),
  body: z.string(),
  block: z.string(),
});
const catalogSchema = z.object({
  revision: z.string(),
  skillPaths: z.array(z.string()),
  skills: z.array(definitionSchema),
  diagnostics: z.array(z.string()),
});
export type SkillScope = Readonly<{
  projectId: string;
  /** 宿主 Pi agentDir：只提供 SDK，并在开关打开时提供全局 skills 目录之一。 */
  agentDir: string;
  /** Project Pi profile：项目技能与 prompts 只从这里读取。 */
  profileDir: string;
  resourceCwd: string;
  projectSkillsDir: string;
  workspaceSkillsDir: string;
  globalSkillDirs: readonly string[];
  globalSkillsEnabled: boolean;
  projectPackageSources: readonly string[];
  sourceKey: string;
}>;
export type SkillCatalog = Readonly<{
  scope: SkillScope;
  revision: string;
  loadedAt: number;
  byName: ReadonlyMap<string, z.infer<typeof definitionSchema>>;
  skillPaths: readonly string[];
  diagnostics: readonly string[];
}>;
const cache = new Map<
  string,
  { generation: number; value?: SkillCatalog; pending?: Promise<SkillCatalog> }
>();
const canonical = (path: string) => (existsSync(path) ? realpathSync(path) : resolve(path));

export function resolveSkillScope(projectId: string, ctx: ProjectContext): SkillScope {
  const profile = getProjectProfile(projectId, ctx);
  const agentDir = canonical(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi/agent"));
  const profileDir = canonical(projectPiProfileDirectory(projectId));
  const resourceCwd = canonical(
    projectHostWorkspace(profile, getProjectRepoState(projectId, ctx).checkout),
  );
  const projectSkillsDir = canonical(join(profileDir, "skills"));
  const workspaceSkillsDir = canonical(join(resourceCwd, ".agents", "skills"));
  const globalSkillDirs = [
    canonical(join(agentDir, "skills")),
    canonical(join(homedir(), ".agents", "skills")),
  ] as const;
  const globalSkillsEnabled = profile.globalSkillsEnabled;
  const projectPackageSources = Object.freeze(
    [...confirmedProjectExtensionSources(projectId)].sort(),
  );
  const sourceKey = createHash("sha256")
    .update(
      JSON.stringify({
        projectId,
        agentDir,
        profileDir,
        resourceCwd,
        projectSkillsDir,
        workspaceSkillsDir,
        globalSkillDirs,
        globalSkillsEnabled,
        projectPackageSources,
        profile,
      }),
    )
    .digest("hex");
  return Object.freeze({
    projectId,
    agentDir,
    profileDir,
    resourceCwd,
    projectSkillsDir,
    workspaceSkillsDir,
    globalSkillDirs,
    globalSkillsEnabled,
    projectPackageSources,
    sourceKey,
  });
}

function scopeSources(scope: SkillScope): { kind: SkillSourceKind; dir: string }[] {
  return [
    { kind: "project", dir: scope.projectSkillsDir },
    { kind: "workspace", dir: scope.workspaceSkillsDir },
    ...(scope.globalSkillsEnabled
      ? scope.globalSkillDirs.map((dir) => ({ kind: "global" as const, dir }))
      : []),
  ];
}

export async function readSkillCatalog(
  scope: SkillScope,
  mode: "display" | "fresh",
  now: () => number = Date.now,
): Promise<SkillCatalog> {
  const prior = cache.get(scope.sourceKey);
  if (mode === "display") {
    if (prior?.value && now() - prior.value.loadedAt < 5_000) return prior.value;
    if (prior?.pending) return prior.pending;
  }
  const entry = {
    generation: (prior?.generation ?? 0) + 1,
    value: prior?.value,
    pending: undefined as Promise<SkillCatalog> | undefined,
  };
  cache.set(scope.sourceKey, entry);
  // An empty namespace is enough before the first run; never clone or fetch for discovery.
  if (!existsSync(scope.resourceCwd)) mkdirSync(scope.resourceCwd, { recursive: true });
  const pending = (async () => {
    let packageSkills: string[];
    try {
      packageSkills = await resolveProjectExtensionSkillPaths(scope.projectId, scope.agentDir);
    } catch (error) {
      throw new Error("skill_catalog_unavailable", { cause: error });
    }
    return await new Promise<SkillCatalog>((accept, reject) => {
      const child = execFile(
        process.execPath,
        [resolve("scripts/pi-host-skill-catalog.mjs")],
        { timeout: 10_000, maxBuffer: 8 * 1024 * 1024, killSignal: "SIGKILL" },
        (error, stdout) => {
          if (error) return reject(new Error("skill_catalog_unavailable", { cause: error }));
          try {
            const wire = catalogSchema.parse(JSON.parse(stdout));
            accept(
              Object.freeze({
                scope,
                revision: wire.revision,
                loadedAt: now(),
                byName: new Map(wire.skills.map((item) => [item.option.name, Object.freeze(item)])),
                skillPaths: Object.freeze(wire.skillPaths),
                diagnostics: Object.freeze(wire.diagnostics),
              }),
            );
          } catch (error) {
            reject(new Error("skill_catalog_unavailable", { cause: error }));
          }
        },
      );
      child.stdin?.end(
        JSON.stringify({
          cwd: scope.resourceCwd,
          agentDir: scope.agentDir,
          sources: scopeSources(scope),
          packageSkills,
        }) + "\n",
      );
    });
  })();
  entry.pending = pending;
  try {
    const value = await pending;
    if (cache.get(scope.sourceKey) === entry) entry.value = value;
    return value;
  } finally {
    if (cache.get(scope.sourceKey) === entry) entry.pending = undefined;
  }
}

export async function listProjectSkills(
  projectId: string,
  ctx: ProjectContext,
  options: { refresh?: boolean } = {},
): Promise<ProjectSkillsList> {
  const scope = resolveSkillScope(projectId, ctx);
  const catalog = await readSkillCatalog(scope, options.refresh ? "fresh" : "display");
  return projectSkillsListSchema.parse({
    projectId,
    globalSkillsEnabled: scope.globalSkillsEnabled,
    skillsDirectory: scope.projectSkillsDir,
    skills: [...catalog.byName.values()].map((item) => ({
      name: item.option.name,
      description: item.option.description,
      source: item.source,
      overridesGlobal: item.overridesGlobal,
    })),
    revision: catalog.revision,
    diagnostics: [...catalog.diagnostics],
  });
}

export async function listChatSkillChoices(
  chatId: string,
  ctx: ProjectContext,
): Promise<ChatSkillChoices> {
  const chat = getChat(chatId, ctx);
  const scope = resolveSkillScope(chat.projectId, ctx);
  try {
    const catalog = await readSkillCatalog(scope, "display");
    return { state: "ready", items: [...catalog.byName.values()].map((item) => item.option) };
  } catch {
    return { state: "unavailable", items: [] };
  }
}

export async function prepareInheritedResources(
  projectId: string,
  ctx: ProjectContext,
): Promise<InheritedResources> {
  const scope = resolveSkillScope(projectId, ctx);
  // 宿主没装托管 Pi 时技能目录读不出来，资源为空仍要能开会话。
  const catalog = await readSkillCatalog(scope, "fresh").catch(() => undefined);
  return {
    kind: "enabled",
    skillRevision: catalog?.revision ?? "unavailable",
    skillPaths: catalog?.skillPaths ?? [],
    promptPaths: [join(scope.profileDir, "prompts")].filter(existsSync),
  };
}
