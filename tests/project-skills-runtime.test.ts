import { afterAll, expect, it } from "vite-plus/test";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startModelFixture } from "../scripts/verify/lib/model-fixture.mjs";

const root = resolve(import.meta.dirname, "..");
const directory = mkdtempSync(join(tmpdir(), "project-skills-runtime-"));
const realHome = process.env.HOME;
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const realAgentDir = originalAgentDir ?? join(realHome ?? homedir(), ".pi", "agent");
const fixtureHome = join(directory, "home");
const hostAgentDir = join(directory, "host-agent");
mkdirSync(join(hostAgentDir, "bin"), { recursive: true });
mkdirSync(join(fixtureHome, ".agents", "skills"), { recursive: true });
if (existsSync(join(realAgentDir, "install"))) {
  symlinkSync(join(realAgentDir, "install"), join(hostAgentDir, "install"), "dir");
}
if (existsSync(join(realAgentDir, "bin", "pi"))) {
  symlinkSync(join(realAgentDir, "bin", "pi"), join(hostAgentDir, "bin", "pi"), "file");
}

process.env.DATABASE_URL = join(directory, "core.sqlite");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");
process.env.SPROUT_REPO_DIR = join(directory, "repos");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
process.env.NODE_ENV = "test";
process.env.APP_ORIGIN = "http://localhost:3000";
process.env.HOME = fixtureHome;
process.env.PI_CODING_AGENT_DIR = hostAgentDir;

const { migrateDatabase } = await import("../src/db/migrate");
migrateDatabase();
const { sqlite } = await import("../src/db");
const { createTestAccount } = await import("./fixtures/accounts");
const { createProject } = await import("../src/domain/project");
const { updateProjectProfile } = await import("../src/domain/project-config");
const { createAgentProfile, addProjectMember } = await import("../src/domain/agent");
const { createDirectChat } = await import("../src/domain/chat");
const { prepareInheritedResources, listChatSkillChoices, listProjectSkills, resolveSkillScope } =
  await import("../src/server/pi-host/skills");
const { resolveSideRuntime } = await import("../src/server/pi-host/side-runtime");
const boundaries = await import("../src/server/functions/project-skills");

const fixture = await startModelFixture({
  privateDir: directory,
  sourceAgentDir: realAgentDir,
});

const account = await createTestAccount("skills-runtime");
const ctx = { userId: account.userId, requestId: "req_skills_runtime" };
const project = createProject({ name: "Skill Runtime" }, ctx);
mkdirSync(join(directory, "repos", project.id), { recursive: true });
updateProjectProfile(project.id, { workDirectory: project.id, defaultBranch: "main" }, ctx);
const scope = resolveSkillScope(project.id, ctx);
mkdirSync(join(scope.resourceCwd, ".git"), { recursive: true });
const agent = createAgentProfile({ name: "Skills Runtime Agent", harness: "pi", persona: "" }, ctx);
addProjectMember(project.id, agent.id, ctx);
const direct = createDirectChat(project.id, agent.id, ctx);

function writeSkill(base: string, name: string, body: string, description = `${name} description`) {
  const folder = join(base, "skills", name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`,
  );
}

writeSkill(scope.profileDir, "shared", "PROJECT_SHARED_BODY", "project shared description");
writeSkill(scope.profileDir, "project-only", "PROJECT_ONLY_BODY");
writeSkill(join(scope.resourceCwd, ".agents"), "shared", "WORKSPACE_SHARED_BODY");
writeSkill(join(scope.resourceCwd, ".agents"), "workspace-only", "WORKSPACE_ONLY_BODY");
writeSkill(hostAgentDir, "shared", "GLOBAL_SHARED_BODY", "global shared description");
writeSkill(hostAgentDir, "workspace-only", "GLOBAL_WORKSPACE_SHADOWED");
writeSkill(hostAgentDir, "global-agent", "AGENT_GLOBAL_BODY", "global agent description");
writeSkill(join(fixtureHome, ".agents"), "home-global", "HOME_GLOBAL_BODY");
const promptDir = join(scope.profileDir, "prompts");
mkdirSync(promptDir, { recursive: true });
writeFileSync(
  join(promptDir, "profile-prompt.md"),
  "---\ndescription: project prompt\n---\nPROJECT_PROMPT",
);
fixture.materializeProfile(scope.profileDir);

const runnerPath = join(root, "scripts/pi-host-runner.mjs");

afterAll(async () => {
  await fixture.close();
  sqlite.close();
  if (realHome === undefined) delete process.env.HOME;
  else process.env.HOME = realHome;
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  rmSync(directory, { recursive: true, force: true });
});

async function waitForEvent(events: Record<string, unknown>[], type: string, stderr: () => string) {
  const started = Date.now();
  while (Date.now() - started < 20000) {
    const event = events.find((item) => item.type === type);
    if (event) return event;
    const failure = events.find((item) => item.type === "failure");
    if (failure) throw new Error(`runner failed: ${JSON.stringify(failure)} ${stderr()}`);
    await new Promise((accept) => setTimeout(accept, 20));
  }
  throw new Error(`timed out waiting for ${type}: ${stderr()}`);
}

async function openRunner(
  side: "chat" | "working",
  resources: Awaited<ReturnType<typeof prepareInheritedResources>>,
) {
  const child = spawn(process.execPath, ["--import", "tsx", runnerPath], {
    cwd: root,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, PI_TELEMETRY: "0" },
  });
  let stderr = "";
  let buffer = "";
  const events: Record<string, unknown>[] = [];
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const raw = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try {
        events.push(JSON.parse(raw));
      } catch {}
    }
  });
  const exited = new Promise<void>((accept) => child.once("exit", () => accept()));
  try {
    child.stdin.write(
      JSON.stringify({
        type: "open",
        side,
        id: "run_00000000",
        instanceId: "ins_00000000",
        sessionId: randomUUID(),
        sessionDirectory: join(directory, "sessions"),
        cwd: scope.resourceCwd,
        agentDir: hostAgentDir,
        profileDir: scope.profileDir,
        providerDir: fixture.profileDir,
        extensionPath: join(root, "pi/sprout-extension.ts"),
        purpose: side === "chat" ? "assistant" : "worker",
        situation: side === "chat" ? undefined : { kind: "dm_worker" },
        projectContext: { kind: "coding" },
        resources,
        profile: {
          id: "cfg_00000000-0000-4000-8000-000000000000",
          name: "Skills Runtime Agent",
          persona: "Probe persona.",
          harness: "pi",
          model: fixture.model("status"),
          updatedAt: "2026-10-24T00:00:00.000Z",
        },
        remote: {
          endpoint: "http://127.0.0.1:1/api/remote/agent",
          secret: randomBytes(32).toString("base64url"),
          projectId: project.id,
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
      }) + "\n",
    );
    const ready = await waitForEvent(events, "ready", () => stderr);
    child.stdin.write(JSON.stringify({ type: "close", id: "run_00000000" }) + "\n");
    await exited;
    return ready.snapshot as {
      resources: {
        resourcesEnabled: boolean;
        skillPaths: string[];
        promptPaths: string[];
        skills: string[];
        prompts: string[];
      };
    };
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

it("resolver, picker, side runtimes, runner, and server boundaries share one effective skill set", async () => {
  const offResources = await prepareInheritedResources(project.id, ctx);
  expect(offResources.kind).toBe("enabled");
  if (offResources.kind !== "enabled") throw new Error("resources disabled");
  expect(offResources.skillPaths).toContain(join(scope.profileDir, "skills", "shared", "SKILL.md"));
  expect(offResources.skillPaths).toContain(
    join(scope.profileDir, "skills", "project-only", "SKILL.md"),
  );
  expect(offResources.skillPaths).toContain(
    join(scope.resourceCwd, ".agents", "skills", "workspace-only", "SKILL.md"),
  );
  expect(offResources.skillPaths).not.toContain(
    join(scope.resourceCwd, ".agents", "skills", "shared", "SKILL.md"),
  );
  expect(offResources.skillPaths.some((path) => path.startsWith(hostAgentDir))).toBe(false);
  expect(offResources.skillPaths.some((path) => path.startsWith(fixtureHome))).toBe(false);
  expect(offResources.promptPaths).toEqual([join(scope.profileDir, "prompts")]);

  const offChoices = await listChatSkillChoices(direct.chat.id, ctx);
  expect(offChoices.state).toBe("ready");
  expect(offChoices.items.map((item) => item.name).sort()).toEqual([
    "project-only",
    "shared",
    "workspace-only",
  ]);
  expect(offChoices.items.find((item) => item.name === "shared")?.description).toBe(
    "project shared description",
  );

  const workingSide = await resolveSideRuntime("working", project.id, ctx);
  const chatSide = await resolveSideRuntime("chat", project.id, ctx);
  expect(workingSide.resources).toEqual(offResources);
  expect(chatSide.resources).toEqual(offResources);
  expect(chatSide.projectExtensions).toEqual([]);

  const offRunner = await openRunner("working", offResources);
  expect(offRunner.resources.resourcesEnabled).toBe(true);
  expect(offRunner.resources.skillPaths).toEqual(offResources.skillPaths);
  expect(offRunner.resources.skills).toEqual(["project-only", "shared", "workspace-only"]);
  expect(offRunner.resources.promptPaths).toEqual(offResources.promptPaths);
  expect(offRunner.resources.prompts).toEqual(["profile-prompt"]);

  const toggled = await boundaries.setProjectGlobalSkillsEnabledBoundary(
    { projectId: project.id, enabled: true },
    account.headers,
    "req_skills_toggle_on",
  );
  expect(toggled.ok).toBe(true);
  if (!toggled.ok) throw new Error("toggle failed");
  expect(toggled.data.globalSkillsEnabled).toBe(true);
  expect(toggled.data.skills.find((skill) => skill.name === "shared")).toMatchObject({
    source: "project",
    overridesGlobal: true,
    description: "project shared description",
  });
  expect(toggled.data.skills.find((skill) => skill.name === "workspace-only")).toMatchObject({
    source: "workspace",
    overridesGlobal: true,
  });
  expect(toggled.data.skills.find((skill) => skill.name === "global-agent")).toMatchObject({
    source: "global",
    overridesGlobal: false,
  });
  expect(toggled.data.skills.find((skill) => skill.name === "home-global")).toMatchObject({
    source: "global",
  });

  const onResources = await prepareInheritedResources(project.id, ctx);
  expect(onResources.kind).toBe("enabled");
  if (onResources.kind !== "enabled") throw new Error("resources disabled");
  expect(onResources.skillPaths).toContain(
    join(hostAgentDir, "skills", "global-agent", "SKILL.md"),
  );
  expect(onResources.skillPaths).toContain(
    join(fixtureHome, ".agents", "skills", "home-global", "SKILL.md"),
  );
  expect(onResources.skillPaths).not.toContain(join(hostAgentDir, "skills", "shared", "SKILL.md"));
  expect(onResources.skillPaths).not.toContain(
    join(hostAgentDir, "skills", "workspace-only", "SKILL.md"),
  );
  expect((await resolveSideRuntime("chat", project.id, ctx)).resources).toEqual(onResources);

  const onChoices = await listChatSkillChoices(direct.chat.id, ctx);
  expect(onChoices.state).toBe("ready");
  expect(onChoices.items.map((item) => item.name).sort()).toEqual([
    "global-agent",
    "home-global",
    "project-only",
    "shared",
    "workspace-only",
  ]);
  expect(onChoices.items.find((item) => item.name === "shared")?.description).toBe(
    "project shared description",
  );
  expect(onChoices.items.find((item) => item.name === "global-agent")?.description).toBe(
    "global agent description",
  );

  const onList = await boundaries.listProjectSkillsBoundary(
    { projectId: project.id, refresh: true },
    account.headers,
    "req_skills_list_on",
  );
  expect(onList.ok).toBe(true);
  if (onList.ok) {
    expect(onList.data.globalSkillsEnabled).toBe(true);
    expect(onList.data.skills.map((skill) => skill.name).sort()).toEqual([
      "global-agent",
      "home-global",
      "project-only",
      "shared",
      "workspace-only",
    ]);
  }

  const onRunner = await openRunner("working", onResources);
  expect(onRunner.resources.skillPaths).toEqual(onResources.skillPaths);
  expect(onRunner.resources.skills).toEqual([
    "global-agent",
    "home-global",
    "project-only",
    "shared",
    "workspace-only",
  ]);

  const chatRunner = await openRunner("chat", onResources);
  expect(chatRunner.resources.resourcesEnabled).toBe(true);
  expect(chatRunner.resources.skillPaths).toEqual(onResources.skillPaths);
  expect(chatRunner.resources.skills).toEqual(onRunner.resources.skills);

  const toggledOff = await boundaries.setProjectGlobalSkillsEnabledBoundary(
    { projectId: project.id, enabled: false },
    account.headers,
    "req_skills_toggle_off",
  );
  expect(toggledOff.ok).toBe(true);
  if (toggledOff.ok) {
    expect(toggledOff.data.globalSkillsEnabled).toBe(false);
    expect(toggledOff.data.skills.map((skill) => skill.name).sort()).toEqual([
      "project-only",
      "shared",
      "workspace-only",
    ]);
  }
  const offList = await listProjectSkills(project.id, ctx, { refresh: true });
  expect(offList.skills.map((skill) => skill.name).sort()).toEqual([
    "project-only",
    "shared",
    "workspace-only",
  ]);
  console.log(
    "PASS runtime: resolver/picker/side-runtime/runner/boundary effective skills and toggle on/off",
  );
}, 120_000);
