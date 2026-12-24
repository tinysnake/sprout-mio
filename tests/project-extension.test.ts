import { afterAll, expect, it } from "vite-plus/test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { homedir, tmpdir } from "node:os";

const directory = mkdtempSync(join(tmpdir(), "project-extension-"));
process.env.DATABASE_URL = join(directory, "test.sqlite");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");
process.env.SPROUT_REPO_DIR = join(directory, "repos");
process.env.SPROUT_PI_ENABLED = "false";

const hostDir = join(directory, "host-agent");
mkdirSync(join(hostDir, "bin"), { recursive: true });
const hostInstall = join(
  process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi/agent"),
  "install",
);
symlinkSync(hostInstall, join(hostDir, "install"), "dir");
process.env.PI_CODING_AGENT_DIR = hostDir;
const fakePi = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const agentDir = args[args.indexOf("--agent-dir") + 1];
const source = args[args.length - 1];
const settingsPath = path.join(agentDir, "settings.json");
const isLocal = (value) =>
  !/^(?:npm:|git:|https?:[/][/]|ssh:[/][/])/.test(String(value).trim());
const inputIdentity = (value) =>
  isLocal(value)
    ? path.resolve(process.cwd(), String(value).trim())
    : String(value).trim();
const settingsIdentity = (value) =>
  isLocal(value)
    ? path.resolve(agentDir, String(value).trim())
    : String(value).trim();
if (process.env.FAKE_PI_LOG) {
  fs.appendFileSync(
    process.env.FAKE_PI_LOG,
    (args.includes("remove") ? "remove " : "install ") + source + "\\n",
  );
}
if (args.includes("remove")) {
  if (process.env.FAKE_PI_REMOVE_RESULT === "fail") {
    console.error("Error: fake remove failed");
    process.exit(1);
  }
  let settings = {};
  try { settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")); } catch {}
  const target = inputIdentity(source);
  settings.packages = (Array.isArray(settings.packages) ? settings.packages : []).filter(
    (item) => settingsIdentity(item) !== target,
  );
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(settings));
  console.log("Removed " + source);
  process.exit(0);
}
console.log("Resolving " + source);
const mode = process.env.FAKE_PI_RESULT ?? "ok";
if (mode === "fail") {
  console.error("Error: fake install failed");
  process.exit(1);
}
const finish = () => {
  fs.mkdirSync(agentDir, { recursive: true });
  const settingsPath = path.join(agentDir, "settings.json");
  let settings = {};
  try { settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")); } catch {}
  const packages = Array.isArray(settings.packages) ? settings.packages : [];
  const target = inputIdentity(source);
  if (!packages.some((item) => settingsIdentity(item) === target)) {
    packages.push(
      isLocal(source)
        ? path.relative(agentDir, target) || "."
        : String(source).trim(),
    );
  }
  settings.packages = packages;
  fs.writeFileSync(settingsPath, JSON.stringify(settings));
  console.log("Installed " + source);
  process.exit(0);
};
if (mode === "slow") setTimeout(finish, 800);
else finish();
`;
writeFileSync(join(hostDir, "bin", "pi"), fakePi);
chmodSync(join(hostDir, "bin", "pi"), 0o755);

const { migrateDatabase } = await import("../src/db/migrate");
migrateDatabase();
const { sqlite, db } = await import("../src/db");
const { projectExtension } = await import("../src/db/schema");
const { createProject } = await import("../src/domain/project");
const { updateProjectProfile, getProjectProfile } = await import("../src/domain/project-config");
const {
  addProjectExtension,
  discardIncompleteProjectExtensions,
  listProjectExtensions,
  removeProjectExtension,
  resolveProjectExtensionPaths,
  ProjectExtensionError,
} = await import("../src/domain/project-extension");
const { newId, ID_PREFIXES } = await import("../src/contracts/ids");
const { classifyProjectExtensionSource, projectExtensionPortabilityWarning } =
  await import("../src/contracts/project-extension");
const { projectPiProfileDirectory } = await import("../src/lib/pi-instance-path");
const { getProjectRepoState } = await import("../src/domain/repository");

const ctx = { userId: "extension-human", requestId: "req_extension" };
sqlite
  .prepare(
    "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
  )
  .run(ctx.userId, "extension", "extension@test.example");

const extensionDir = join(directory, "local-extension");
mkdirSync(extensionDir, { recursive: true });
writeFileSync(
  join(extensionDir, "package.json"),
  JSON.stringify({ name: "local-extension", version: "1.0.0", keywords: ["pi-extension"] }),
);
writeFileSync(
  join(extensionDir, "index.js"),
  'export default function (pi) { pi.registerTool({ name: "local_probe", label: "Local Probe", description: "probe", parameters: {}, execute: async () => ({ content: [] }) }); }\n',
);

async function waitFor<T>(check: () => T | undefined | false, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("waitFor timeout");
}

async function failureOf(fn: () => unknown): Promise<InstanceType<typeof ProjectExtensionError>> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ProjectExtensionError);
    return error as InstanceType<typeof ProjectExtensionError>;
  }
  throw new Error("expected ProjectExtensionError");
}

function failInstalledInsertFor(source: string, trigger: string): void {
  const escaped = source.replaceAll("'", "''");
  sqlite.exec(
    `CREATE TRIGGER ${trigger} BEFORE INSERT ON project_extension WHEN NEW.source = '${escaped}' AND NEW.status = 'installed' BEGIN SELECT RAISE(ABORT, 'forced persistence failure'); END;`,
  );
}

afterAll(() => {
  delete process.env.FAKE_PI_RESULT;
  delete process.env.FAKE_PI_REMOVE_RESULT;
  delete process.env.FAKE_PI_LOG;
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});

it("warns before installing local extensions, especially for container and Machine Projects", async () => {
  expect(classifyProjectExtensionSource("npm:pi-web-access")).toBe("package");
  expect(classifyProjectExtensionSource("git:github.com/example/plugin")).toBe("package");
  expect(classifyProjectExtensionSource("./local-plugin")).toBe("local");
  expect(classifyProjectExtensionSource("github:example/plugin")).toBe("local");
  expect(classifyProjectExtensionSource("builtin:mcp")).toBe("local");

  const project = createProject({ name: "Local extension warning" }, ctx);
  expect(getProjectProfile(project.id, ctx).environmentKind).toBe("remote_machine");
  const machineError = await failureOf(() =>
    addProjectExtension({ projectId: project.id, source: extensionDir }, ctx),
  );
  expect(machineError.code).toBe("validation_failed");
  expect(machineError.message).toContain("远程 Machine");
  expect(machineError.message).toContain("不会复制");
  expect(listProjectExtensions({ projectId: project.id }, ctx).items).toHaveLength(0);

  updateProjectProfile(project.id, { environmentKind: "container" }, ctx);
  const containerError = await failureOf(() =>
    addProjectExtension({ projectId: project.id, source: extensionDir }, ctx),
  );
  expect(containerError.message).toContain("容器");
  expect(projectExtensionPortabilityWarning("npm:demo", "container")).toBeUndefined();
  expect(listProjectExtensions({ projectId: project.id }, ctx).items).toHaveLength(0);
});

it("rejects version and path aliases that Pi treats as the same package", async () => {
  process.env.FAKE_PI_RESULT = "ok";
  const project = createProject({ name: "Pi package identity" }, ctx);
  updateProjectProfile(project.id, { environmentKind: "container" }, ctx);
  const npmStarted = await addProjectExtension(
    { projectId: project.id, source: "npm:identity-demo@1" },
    ctx,
  );
  await waitFor(() => {
    const row = listProjectExtensions({ projectId: project.id }, ctx).items.find(
      (item) => item.id === npmStarted.id,
    );
    return row?.status === "installed" ? row : undefined;
  });
  const npmConflict = await failureOf(() =>
    addProjectExtension({ projectId: project.id, source: "npm:identity-demo@2" }, ctx),
  );
  expect(npmConflict.code).toBe("conflict");
  expect(npmConflict.message).toBe("该扩展已安装。");
  expect(listProjectExtensions({ projectId: project.id }, ctx).items).toHaveLength(1);

  const localProject = createProject({ name: "Pi local path identity" }, ctx);
  updateProjectProfile(localProject.id, { environmentKind: "container" }, ctx);
  const localStarted = await addProjectExtension(
    { projectId: localProject.id, source: extensionDir, confirmedLocalExtension: true },
    ctx,
  );
  await waitFor(() => {
    const row = listProjectExtensions({ projectId: localProject.id }, ctx).items.find(
      (item) => item.id === localStarted.id,
    );
    return row?.status === "installed" ? row : undefined;
  });
  const workspace = getProjectRepoState(localProject.id, ctx).workspacePath;
  if (!workspace) throw new Error("missing local workspace");
  const relativeSource = relative(workspace, extensionDir);
  const pathConflict = await failureOf(() =>
    addProjectExtension(
      { projectId: localProject.id, source: relativeSource, confirmedLocalExtension: true },
      ctx,
    ),
  );
  expect(pathConflict.code).toBe("conflict");
  expect(pathConflict.message).toBe("该扩展已安装。");
  expect(listProjectExtensions({ projectId: localProject.id }, ctx).items).toHaveLength(1);
});

it("normalizes workspace-relative local sources for identity, persistence, cleanup and resolution", async () => {
  process.env.FAKE_PI_RESULT = "ok";
  delete process.env.FAKE_PI_LOG;
  const project = createProject({ name: "Workspace relative local extension" }, ctx);
  updateProjectProfile(project.id, { environmentKind: "container" }, ctx);
  const profileDir = projectPiProfileDirectory(project.id);
  const workspace = getProjectRepoState(project.id, ctx).workspacePath;
  if (!workspace) throw new Error("missing project workspace");
  const localDir = join(workspace, "workspace-local-extension");
  mkdirSync(localDir, { recursive: true });
  writeFileSync(
    join(localDir, "package.json"),
    JSON.stringify({
      name: "workspace-local-extension",
      version: "1.0.0",
      keywords: ["pi-extension"],
    }),
  );
  writeFileSync(
    join(localDir, "index.js"),
    'export default function (pi) { pi.registerTool({ name: "workspace_probe", label: "Workspace Probe", description: "probe", parameters: {}, execute: async () => ({ content: [] }) }); }\n',
  );

  const started = await addProjectExtension(
    { projectId: project.id, source: "./workspace-local-extension", confirmedLocalExtension: true },
    ctx,
  );
  expect(started.source).toBe(localDir);
  await waitFor(() => {
    const row = listProjectExtensions({ projectId: project.id }, ctx).items.find(
      (item) => item.id === started.id,
    );
    return row?.status === "installed" ? row : undefined;
  });
  const settingsPath = join(profileDir, "settings.json");
  expect(JSON.parse(readFileSync(settingsPath, "utf8")).packages).toEqual([
    relative(profileDir, localDir),
  ]);
  expect(await resolveProjectExtensionPaths(project.id, hostDir)).toEqual([localDir]);

  const duplicate = await failureOf(() =>
    addProjectExtension(
      { projectId: project.id, source: localDir, confirmedLocalExtension: true },
      ctx,
    ),
  );
  expect(duplicate.code).toBe("conflict");
  expect(listProjectExtensions({ projectId: project.id }, ctx).items).toHaveLength(1);

  const logPath = join(directory, "workspace-relative.log");
  process.env.FAKE_PI_LOG = logPath;
  const other = await addProjectExtension(
    { projectId: project.id, source: "npm:workspace-other" },
    ctx,
  );
  await waitFor(() => {
    const row = listProjectExtensions({ projectId: project.id }, ctx).items.find(
      (item) => item.id === other.id,
    );
    return row?.status === "installed" ? row : undefined;
  });
  expect(readFileSync(logPath, "utf8").trim().split("\n")).toEqual(["install npm:workspace-other"]);
  expect(JSON.parse(readFileSync(settingsPath, "utf8")).packages).toContain(
    relative(profileDir, localDir),
  );
  expect(await resolveProjectExtensionPaths(project.id, hostDir)).toEqual([localDir]);
  delete process.env.FAKE_PI_LOG;
});

it("rolls back the Pi profile when saving the installed record fails", async () => {
  process.env.FAKE_PI_RESULT = "ok";
  delete process.env.FAKE_PI_REMOVE_RESULT;
  const project = createProject({ name: "Persist rollback" }, ctx);
  updateProjectProfile(project.id, { environmentKind: "container" }, ctx);
  failInstalledInsertFor("npm:persist-rollback", "fail_persist_rollback");
  try {
    const started = await addProjectExtension(
      { projectId: project.id, source: "npm:persist-rollback" },
      ctx,
    );
    const failed = await waitFor(() => {
      const row = listProjectExtensions(
        { projectId: project.id, transientJobIds: [started.id] },
        ctx,
      ).items.find((item) => item.id === started.id);
      return row?.status === "failed" ? row : undefined;
    });
    expect(failed.message).toBe("保存扩展记录失败，已回滚安装，请重试。");
    const settings = JSON.parse(
      readFileSync(join(projectPiProfileDirectory(project.id), "settings.json"), "utf8"),
    );
    expect(settings.packages ?? []).not.toContain("npm:persist-rollback");
    expect(listProjectExtensions({ projectId: project.id }, ctx).items).toHaveLength(0);
    expect(await resolveProjectExtensionPaths(project.id, hostDir)).toEqual([]);
  } finally {
    sqlite.exec("DROP TRIGGER IF EXISTS fail_persist_rollback");
  }
});

it("keeps unconfirmed extensions unloaded after rollback failure and recovers on retry", async () => {
  process.env.FAKE_PI_RESULT = "ok";
  process.env.FAKE_PI_REMOVE_RESULT = "fail";
  const project = createProject({ name: "Rollback failure recovery" }, ctx);
  updateProjectProfile(project.id, { environmentKind: "container" }, ctx);
  failInstalledInsertFor(extensionDir, "fail_rollback_retry");
  try {
    const started = await addProjectExtension(
      { projectId: project.id, source: extensionDir, confirmedLocalExtension: true },
      ctx,
    );
    const failed = await waitFor(() => {
      const row = listProjectExtensions(
        { projectId: project.id, transientJobIds: [started.id] },
        ctx,
      ).items.find((item) => item.id === started.id);
      return row?.status === "failed" ? row : undefined;
    });
    expect(failed.message).toContain("无法自动回滚");
    expect(failed.message).toContain("不会加载");
    const settingsPath = join(projectPiProfileDirectory(project.id), "settings.json");
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).packages).toContain(
      relative(projectPiProfileDirectory(project.id), extensionDir),
    );
    expect(listProjectExtensions({ projectId: project.id }, ctx).items).toHaveLength(0);
    expect(await resolveProjectExtensionPaths(project.id, hostDir)).toEqual([]);

    sqlite.exec("DROP TRIGGER IF EXISTS fail_rollback_retry");
    delete process.env.FAKE_PI_REMOVE_RESULT;
    const logPath = join(directory, "rollback-recovery.log");
    process.env.FAKE_PI_LOG = logPath;
    const retried = await addProjectExtension(
      { projectId: project.id, source: extensionDir, confirmedLocalExtension: true },
      ctx,
    );
    await waitFor(() => {
      const row = listProjectExtensions({ projectId: project.id }, ctx).items.find(
        (item) => item.id === retried.id,
      );
      return row?.status === "installed" ? row : undefined;
    });
    expect(readFileSync(logPath, "utf8").trim().split("\n")).toEqual([
      `remove ${extensionDir}`,
      `install ${extensionDir}`,
    ]);
    expect(await resolveProjectExtensionPaths(project.id, hostDir)).toEqual([extensionDir]);
  } finally {
    delete process.env.FAKE_PI_LOG;
    sqlite.exec("DROP TRIGGER IF EXISTS fail_rollback_retry");
  }
});

it("does not load a package left in the profile after interruption and cleans it before retry", async () => {
  process.env.FAKE_PI_RESULT = "ok";
  delete process.env.FAKE_PI_REMOVE_RESULT;
  const project = createProject({ name: "Interrupted profile install" }, ctx);
  updateProjectProfile(project.id, { environmentKind: "container" }, ctx);
  const profileDir = projectPiProfileDirectory(project.id);
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(join(profileDir, "settings.json"), JSON.stringify({ packages: [extensionDir] }));
  expect(await resolveProjectExtensionPaths(project.id, hostDir)).toEqual([]);

  const logPath = join(directory, "interrupted-recovery.log");
  process.env.FAKE_PI_LOG = logPath;
  try {
    const started = await addProjectExtension(
      { projectId: project.id, source: extensionDir, confirmedLocalExtension: true },
      ctx,
    );
    await waitFor(() => {
      const row = listProjectExtensions({ projectId: project.id }, ctx).items.find(
        (item) => item.id === started.id,
      );
      return row?.status === "installed" ? row : undefined;
    });
    expect(readFileSync(logPath, "utf8").trim().split("\n")).toEqual([
      `remove ${extensionDir}`,
      `install ${extensionDir}`,
    ]);
    expect(await resolveProjectExtensionPaths(project.id, hostDir)).toEqual([extensionDir]);
  } finally {
    delete process.env.FAKE_PI_LOG;
  }
});

it("installs in background with progress, conflicts, retry, recovery and real SDK path resolution", async () => {
  const project = createProject({ name: "Background extension install" }, ctx);
  updateProjectProfile(project.id, { environmentKind: "container" }, ctx);

  process.env.FAKE_PI_RESULT = "slow";
  const started = await addProjectExtension(
    { projectId: project.id, source: "npm:slow-demo" },
    ctx,
  );
  expect(started.status).toBe("installing");
  expect(started.sourceKind).toBe("package");
  expect(
    (
      await failureOf(() =>
        addProjectExtension({ projectId: project.id, source: "npm:other-demo" }, ctx),
      )
    ).code,
  ).toBe("conflict");

  expect(
    listProjectExtensions({ projectId: project.id }, ctx).items.find(
      (item) => item.id === started.id,
    ),
  ).toBeUndefined();
  await waitFor(() => {
    const row = listProjectExtensions(
      { projectId: project.id, transientJobIds: [started.id] },
      ctx,
    ).items.find((item) => item.id === started.id);
    return row?.output.includes("Resolving npm:slow-demo") && row.status === "installing"
      ? row
      : undefined;
  });
  const installed = await waitFor(() => {
    const row = listProjectExtensions({ projectId: project.id }, ctx).items.find(
      (item) => item.id === started.id,
    );
    return row?.status === "installed" ? row : undefined;
  });
  expect(installed.message).toBe("安装完成");
  expect(installed.output).toContain("Installed npm:slow-demo");
  expect(
    JSON.parse(readFileSync(join(projectPiProfileDirectory(project.id), "settings.json"), "utf8")),
  ).toEqual({
    packages: ["npm:slow-demo"],
  });
  expect(
    (
      await failureOf(() =>
        addProjectExtension({ projectId: project.id, source: "npm:slow-demo" }, ctx),
      )
    ).message,
  ).toBe("该扩展已安装。");

  process.env.FAKE_PI_RESULT = "fail";
  const failedStart = await addProjectExtension(
    { projectId: project.id, source: "npm:retry-demo" },
    ctx,
  );
  const failed = await waitFor(() => {
    const row = listProjectExtensions(
      { projectId: project.id, transientJobIds: [failedStart.id] },
      ctx,
    ).items.find((item) => item.id === failedStart.id);
    return row?.status === "failed" ? row : undefined;
  });
  expect(failed.message).toContain("安装失败");
  expect(failed.output).toContain("fake install failed");
  expect(failed.finishedAt).not.toBeNull();
  expect(
    listProjectExtensions({ projectId: project.id }, ctx).items.find(
      (item) => item.id === failedStart.id,
    ),
  ).toBeUndefined();

  process.env.FAKE_PI_RESULT = "ok";
  const freshStart = await addProjectExtension(
    { projectId: project.id, source: "npm:fresh-demo" },
    ctx,
  );
  expect(
    listProjectExtensions(
      { projectId: project.id, transientJobIds: [failedStart.id, freshStart.id] },
      ctx,
    ).items.find((item) => item.id === failedStart.id),
  ).toBeUndefined();
  await waitFor(() => {
    const row = listProjectExtensions(
      { projectId: project.id, transientJobIds: [freshStart.id] },
      ctx,
    ).items.find((item) => item.id === freshStart.id);
    return row?.status === "installed" ? row : undefined;
  });

  process.env.FAKE_PI_RESULT = "fail";
  const secondFailedStart = await addProjectExtension(
    { projectId: project.id, source: "npm:retry-demo" },
    ctx,
  );
  await waitFor(() => {
    const row = listProjectExtensions(
      { projectId: project.id, transientJobIds: [secondFailedStart.id] },
      ctx,
    ).items.find((item) => item.id === secondFailedStart.id);
    return row?.status === "failed" ? row : undefined;
  });
  process.env.FAKE_PI_RESULT = "ok";
  const retried = await addProjectExtension(
    { projectId: project.id, source: "npm:retry-demo" },
    ctx,
  );
  expect(retried.id).toBe(secondFailedStart.id);
  expect(retried.status).toBe("installing");
  await waitFor(() => {
    const row = listProjectExtensions(
      { projectId: project.id, transientJobIds: [retried.id] },
      ctx,
    ).items.find((item) => item.id === retried.id);
    return row?.status === "installed" ? row : undefined;
  });

  const recoverProject = createProject({ name: "Recover installing extension" }, ctx);
  const now = new Date();
  db.insert(projectExtension)
    .values({
      id: newId(ID_PREFIXES.projectExtension),
      projectId: recoverProject.id,
      source: "npm:interrupted",
      status: "installing",
      message: "安装中",
      output: "",
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
    })
    .run();
  expect(discardIncompleteProjectExtensions()).toBeGreaterThan(0);
  expect(listProjectExtensions({ projectId: recoverProject.id }, ctx).items).toHaveLength(0);

  const localProject = createProject({ name: "Local SDK resolver" }, ctx);
  const localStarted = await addProjectExtension(
    { projectId: localProject.id, source: extensionDir, confirmedLocalExtension: true },
    ctx,
  );
  expect(localStarted.sourceKind).toBe("local");
  await waitFor(() => {
    const row = listProjectExtensions({ projectId: localProject.id }, ctx).items.find(
      (item) => item.id === localStarted.id,
    );
    return row?.status === "installed" ? row : undefined;
  });
  const paths = await resolveProjectExtensionPaths(localProject.id, hostDir);
  expect(paths).toEqual([extensionDir]);
  expect(await resolveProjectExtensionPaths(localProject.id, hostDir)).toEqual([extensionDir]);

  const removed = await removeProjectExtension(
    { projectId: localProject.id, id: localStarted.id },
    ctx,
  );
  expect(removed.status).toBe("installed");
  expect(listProjectExtensions({ projectId: localProject.id }, ctx).items).toHaveLength(0);
  expect(await resolveProjectExtensionPaths(localProject.id, hostDir)).toEqual([]);
  expect(
    await removeProjectExtension({ projectId: localProject.id, id: localStarted.id }, ctx).catch(
      (error: unknown) => error,
    ),
  ).toMatchObject({ code: "not_found" });
});
