import { afterAll, expect, it } from "vite-plus/test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
const directory = mkdtempSync(join(tmpdir(), "chat-skills-"));
process.env.DATABASE_URL = join(directory, "test.sqlite");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");
process.env.SPROUT_REPO_DIR = join(directory, "repos");
process.env.SPROUT_PI_ENABLED = "false";
const { migrateDatabase } = await import("../src/db/migrate");
migrateDatabase();
const { sqlite } = await import("../src/db");
const { createProject } = await import("../src/domain/project");
const { updateProjectProfile, getProjectProfile } = await import("../src/domain/project-config");
const { setProjectGlobalSkillsEnabled } = await import("../src/domain/project-skills");
const {
  readSkillCatalog,
  resolveSkillScope,
  prepareInheritedResources,
  listChatSkillChoices,
  listProjectSkills,
} = await import("../src/server/pi-host/skills");
const ctx = { userId: "skill-human", requestId: "req_skills" };
sqlite
  .prepare(
    "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
  )
  .run(ctx.userId, "skills", "skills@test.example");
afterAll(() => {
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});
const writeSkill = (base: string, name: string, body: string) => {
  const folder = join(base, "skills", name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "SKILL.md"),
    `---\nname: ${name}\ndescription: selected fixture\n---\n${body}\n`,
  );
};

it("fresh catalogs separate Project scopes before any run; display coalesce; global toggle defaults off", async () => {
  const a = createProject({ name: "skills A" }, ctx);
  const b = createProject({ name: "skills B" }, ctx);
  for (const [project, name] of [
    [a, "only-a"],
    [b, "only-b"],
  ] as const) {
    updateProjectProfile(project.id, { workDirectory: project.id, defaultBranch: "main" }, ctx);
    writeSkill(join(directory, "repos", project.id, ".agents"), name, "workspace body");
  }
  const { createAgentProfile, addProjectMember } = await import("../src/domain/agent");
  const { createDirectChat } = await import("../src/domain/chat");
  const agent = createAgentProfile({ name: "Skills", persona: "", harness: "pi" }, ctx);
  addProjectMember(a.id, agent.id, ctx);
  const direct = createDirectChat(a.id, agent.id, ctx);
  expect(
    sqlite.prepare("SELECT count(*) AS n FROM agent_run WHERE chat_id=?").get(direct.chat.id),
  ).toEqual({ n: 0 });
  expect(
    (await listChatSkillChoices(direct.chat.id, ctx)).items.some((item) => item.name === "only-a"),
  ).toBe(true);
  console.log("PASS candidate: catalog available before Chat first run");
  const scope = resolveSkillScope(a.id, ctx);
  expect(scope.globalSkillsEnabled).toBe(false);
  expect(getProjectProfile(a.id, ctx).globalSkillsEnabled).toBe(false);
  expect(scope.projectSkillsDir).toBe(join(scope.profileDir, "skills"));
  const [first, second] = await Promise.all([
    readSkillCatalog(scope, "display"),
    readSkillCatalog(scope, "display"),
  ]);
  expect(first).toBe(second);
  expect(first.byName.has("only-a")).toBe(true);
  expect(first.byName.has("only-b")).toBe(false);
  expect(first.byName.get("only-a")?.source).toBe("workspace");
  const other = await readSkillCatalog(resolveSkillScope(b.id, ctx), "fresh");
  expect(other.byName.has("only-b")).toBe(true);
  expect(other.byName.has("only-a")).toBe(false);
  const prepared = await prepareInheritedResources(a.id, ctx);
  expect(prepared.kind).toBe("enabled");
  if (prepared.kind === "enabled") {
    expect(prepared.skillPaths).toContain(first.byName.get("only-a")?.filePath);
  }
  console.log(
    "PASS foundation: zero-run Project isolation, display coalescing, default-off manifest",
  );
});

it("global toggle loads only host agentDir skills and ~/.agents/skills; project overrides workspace overrides global; packages excluded", async () => {
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  const originalHome = process.env.HOME;
  const home = join(directory, "fixture-home");
  mkdirSync(home, { recursive: true });
  const hostInstall = join(
    originalAgentDir ?? join(originalHome ?? homedir(), ".pi/agent"),
    "install",
  );
  process.env.HOME = home;
  const agentDir = join(directory, "fixture-agent");
  mkdirSync(agentDir, { recursive: true });
  symlinkSync(hostInstall, join(agentDir, "install"), "dir");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const project = createProject({ name: "Skill sources" }, ctx);
    mkdirSync(join(directory, "repos", project.id), { recursive: true });
    updateProjectProfile(project.id, { workDirectory: project.id, defaultBranch: "main" }, ctx);
    const scope = resolveSkillScope(project.id, ctx);
    mkdirSync(join(scope.resourceCwd, ".git"), { recursive: true });

    // 宿主包技能与设置不应进入全局来源。
    const enabledPackage = join(directory, "enabled-package");
    const disabledPackage = join(directory, "disabled-package");
    for (const [folder, name] of [
      [enabledPackage, "enabled-proof"],
      [disabledPackage, "disabled-proof"],
    ]) {
      writeSkill(folder!, name!, "package body");
      writeFileSync(
        join(folder!, "package.json"),
        JSON.stringify({ name, pi: { skills: ["./skills"] } }),
      );
    }
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({
        packages: [{ source: enabledPackage }, { source: disabledPackage, skills: [] }],
      }),
    );

    writeSkill(scope.profileDir, "project-proof", "profile body");
    writeSkill(join(scope.resourceCwd, ".agents"), "project-proof", "workspace shadowed body");
    writeSkill(join(scope.resourceCwd, ".agents"), "workspace-proof", "workspace body");
    writeSkill(join(scope.resourceCwd, ".agents"), "shared-global", "workspace shared body");
    writeSkill(agentDir, "global-agent", "agent global body");
    writeSkill(agentDir, "project-proof", "global shadowed body");
    writeSkill(agentDir, "workspace-proof", "global workspace shadowed body");
    writeSkill(agentDir, "shared-global", "global shared shadowed body");
    writeSkill(join(home, ".agents"), "global-home", "home global body");
    writeSkill(join(home, ".agents"), "global-agent", "second global same name");

    const off = await readSkillCatalog(scope, "fresh");
    expect(off.byName.has("project-proof")).toBe(true);
    expect(off.byName.get("project-proof")?.source).toBe("project");
    expect(off.byName.get("project-proof")?.block).toContain("profile body");
    expect(off.byName.get("workspace-proof")?.source).toBe("workspace");
    expect(off.byName.get("workspace-proof")?.block).toContain("workspace body");
    expect(off.byName.has("global-agent")).toBe(false);
    expect(off.byName.has("global-home")).toBe(false);
    expect(off.byName.has("enabled-proof")).toBe(false);
    expect(off.byName.has("disabled-proof")).toBe(false);

    const toggled = setProjectGlobalSkillsEnabled({ projectId: project.id, enabled: true }, ctx);
    expect(toggled).toBe(true);
    expect(getProjectProfile(project.id, ctx).globalSkillsEnabled).toBe(true);
    const onScope = resolveSkillScope(project.id, ctx);
    expect(onScope.globalSkillsEnabled).toBe(true);
    expect(onScope.sourceKey).not.toBe(scope.sourceKey);
    const on = await readSkillCatalog(onScope, "fresh");
    expect(on.byName.get("project-proof")?.source).toBe("project");
    expect(on.byName.get("project-proof")?.overridesGlobal).toBe(true);
    expect(on.byName.get("project-proof")?.block).toContain("profile body");
    expect(on.byName.get("workspace-proof")?.source).toBe("workspace");
    expect(on.byName.get("workspace-proof")?.overridesGlobal).toBe(true);
    expect(on.byName.get("shared-global")?.source).toBe("workspace");
    expect(on.byName.get("shared-global")?.overridesGlobal).toBe(true);
    expect(on.byName.get("global-agent")?.source).toBe("global");
    expect(on.byName.get("global-agent")?.overridesGlobal).toBe(false);
    expect(on.byName.get("global-agent")?.block).toContain("agent global body");
    expect(on.byName.get("global-home")?.source).toBe("global");
    expect(on.byName.get("global-home")?.block).toContain("home global body");
    expect(on.byName.has("enabled-proof")).toBe(false);
    expect(on.byName.has("disabled-proof")).toBe(false);
    expect(on.skillPaths).not.toContain(
      join(scope.resourceCwd, ".agents/skills/project-proof/SKILL.md"),
    );
    expect(on.skillPaths.every((path) => !path.includes("enabled-package"))).toBe(true);

    const listed = await listProjectSkills(project.id, ctx, { refresh: true });
    expect(listed.globalSkillsEnabled).toBe(true);
    expect(listed.skills.find((skill) => skill.name === "project-proof")).toMatchObject({
      source: "project",
      overridesGlobal: true,
    });
    expect(listed.skills.find((skill) => skill.name === "global-agent")).toMatchObject({
      source: "global",
      overridesGlobal: false,
    });
    expect(listed.skills.some((skill) => skill.name.startsWith("enabled"))).toBe(false);

    // 项目配置目录 skills 与项目 workspace .agents/skills 是仅有的项目来源。
    expect(scope.projectSkillsDir).toBe(join(scope.profileDir, "skills"));
    expect(scope.workspaceSkillsDir).toBe(join(scope.resourceCwd, ".agents", "skills"));
    expect(scope.globalSkillDirs).toEqual([
      join(realpathSync(agentDir), "skills"),
      join(realpathSync(home), ".agents", "skills"),
    ]);

    writeSkill(scope.profileDir, "project-proof", "new profile body");
    const cached = await readSkillCatalog(onScope, "display");
    expect(cached.revision).toBe(on.revision);
    expect(cached.byName.get("project-proof")?.block).toContain("profile body");
    expect(cached.byName.get("project-proof")?.block).not.toContain("new profile body");
    const fresh = await readSkillCatalog(onScope, "fresh");
    expect(fresh.byName.get("project-proof")?.block).toContain("new profile body");
    expect(fresh.revision).not.toBe(on.revision);
    expect(await readSkillCatalog(onScope, "display")).toBe(fresh);

    const projectPromptDir = join(scope.profileDir, "prompts");
    mkdirSync(projectPromptDir, { recursive: true });
    writeFileSync(
      join(projectPromptDir, "project-only.md"),
      "---\ndescription: project prompt\n---\nPROJECT_PROMPT",
    );
    mkdirSync(join(agentDir, "prompts"), { recursive: true });
    writeFileSync(
      join(agentDir, "prompts", "host-only.md"),
      "---\ndescription: host prompt\n---\nHOST_PROMPT",
    );
    const inherited = await prepareInheritedResources(project.id, ctx);
    expect(inherited.kind).toBe("enabled");
    if (inherited.kind === "enabled") {
      expect(inherited.promptPaths).toEqual([realpathSync(projectPromptDir)]);
      expect(inherited.skillPaths).toContain(fresh.byName.get("global-home")?.filePath);
    }

    expect(setProjectGlobalSkillsEnabled({ projectId: project.id, enabled: false }, ctx)).toBe(
      false,
    );
    const offAgain = await readSkillCatalog(resolveSkillScope(project.id, ctx), "fresh");
    expect(offAgain.byName.has("global-agent")).toBe(false);
    expect(offAgain.byName.has("global-home")).toBe(false);
    console.log(
      "PASS foundation: toggle off/on, profile/workspace/global precedence, isolated global dirs, package exclusion, fresh rescan",
    );
  } finally {
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  }
});
