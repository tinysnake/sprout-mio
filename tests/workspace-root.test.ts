import { afterAll, expect, it } from "vite-plus/test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";

/**
 * 租约的存在与否与「能不能看工作区」无关：这里不启动任何 run、不申请租约，
 * 只按会话身份解析根。跨 Project 的读取必须在解析根这一步就被拒。
 */
const directory = mkdtempSync(join(tmpdir(), "workspace-root-"));
process.env.DATABASE_URL = join(directory, "test.sqlite");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");
process.env.SPROUT_REPO_DIR = join(directory, "repos");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("base64url");
const { startRuntime, shutdownRuntime } = await import("../src/server/runtime");
await startRuntime();
const { sqlite } = await import("../src/db");
const { createProject } = await import("../src/domain/project");
const { createAgentProfile, addProjectMember } = await import("../src/domain/agent");
const chats = await import("../src/domain/chat");
const { listWorkspaceTree, resolveWorkspaceRoot } = await import("../src/domain/workspace");
const { getProjectProfile, previewProjectSource, updateProjectProfile } =
  await import("../src/domain/project-config");
const { boundProjectPath, expandSource } = await import("../src/domain/project-source");
const { getProjectRepoState, prepareProjectRepo } = await import("../src/domain/repository");

const owner = { userId: "workspace-owner", requestId: "req_workspace" };
sqlite
  .prepare(
    "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
  )
  .run(owner.userId, "Human", "attachments@test.local");
const project = createProject({ name: "Workspace" }, owner);
const profile = createAgentProfile({ name: "Alpha", persona: "", harness: "pi" }, owner);
addProjectMember(project.id, profile.id, owner);
const chat = chats.createDirectChat(project.id, profile.id, owner).chat;
const anotherAgent = createAgentProfile({ name: "Beta", persona: "", harness: "pi" }, owner);
addProjectMember(project.id, anotherAgent.id, owner);
const anotherChat = chats.createDirectChat(project.id, anotherAgent.id, owner).chat;

afterAll(async () => {
  await shutdownRuntime("workspace-root-test");
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});

it("两个 Agent 的 Chat 共用 Project 自动目录", () => {
  const root = resolveWorkspaceRoot(project.id, chat.id, owner);
  expect(root?.kind).toBe("workspace");
  expect(root.path).toBe(join(directory, "repos", ".workspaces", project.id));
  expect(resolveWorkspaceRoot(project.id, anotherChat.id, owner)).toEqual(root);
});

it("根目录不存在时按 not_found 呈现，不在磁盘上留下空壳", async () => {
  const root = resolveWorkspaceRoot(project.id, chat.id, owner);
  expect(root).toBeDefined();
  await expect(listWorkspaceTree(root!, "")).rejects.toMatchObject({ code: "not_found" });
});

it("一个 Chat 看到的项目文件也能在另一个 Chat 中列出", async () => {
  const root = resolveWorkspaceRoot(project.id, chat.id, owner);
  mkdirSync(root!.path, { recursive: true });
  writeFileSync(join(root!.path, "notes.md"), "# 记录\n");
  const tree = await listWorkspaceTree(resolveWorkspaceRoot(project.id, anotherChat.id, owner), "");
  expect(tree.root).toBe("workspace");
  expect(tree.entries.map((entry) => [entry.name, entry.previewKind])).toEqual([
    ["notes.md", "markdown"],
  ]);
});

it("Worktree 预览不初始化 Git，确认后等待首个提交", async () => {
  const path = join(directory, "repos", "selected");
  mkdirSync(path);
  writeFileSync(join(path, "notes.md"), "existing");
  expect(previewProjectSource(project.id, "selected", "worktree", owner)).toEqual({
    kind: "needs_init",
    path,
  });
  expect(() =>
    updateProjectProfile(project.id, { source: "selected", environmentKind: "worktree" }, owner),
  ).toThrow();
  expect(existsSync(join(path, ".git"))).toBe(false);
  updateProjectProfile(
    project.id,
    { source: "selected", environmentKind: "worktree", initializeGit: true },
    owner,
  );
  expect(getProjectRepoState(project.id, owner)).toMatchObject({
    workspacePath: path,
    preparation: "waiting_for_commit",
  });
  expect(previewProjectSource(project.id, "selected", "container", owner)).toEqual({
    kind: "needs_remote",
  });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", path, ...args], { encoding: "utf8" }).trim();
  expect(git("status", "--porcelain")).toBe("?? notes.md");
  git("add", "notes.md");
  git(
    "-c",
    "user.email=test@example.test",
    "-c",
    "user.name=Test",
    "commit",
    "-qm",
    "Initial commit",
  );
  expect((await prepareProjectRepo(project.id, owner)).commit).toBe(git("rev-parse", "HEAD"));
  git("remote", "add", "origin", "git@example.test:team/project.git");
  expect(previewProjectSource(project.id, "selected", "container", owner)).toEqual({
    kind: "remote",
    url: "git@example.test:team/project.git",
  });
  updateProjectProfile(project.id, { source: "selected", environmentKind: "container" }, owner);
  expect(git("remote", "get-url", "origin")).toBe("git@example.test:team/project.git");
  const state = getProjectRepoState(project.id, owner);
  expect(state.preparation).toBe("target");
  expect(state.checkout).toBeUndefined();
});

it("未绑定机器的 remote_machine 配置仍使用宿主共享副本", () => {
  const standalone = createProject({ name: "Legacy source" }, owner);
  updateProjectProfile(
    standalone.id,
    { gitRemote: "https://example.test/team/legacy.git", defaultBranch: "main" },
    owner,
  );
  expect(getProjectRepoState(standalone.id, owner)).toMatchObject({
    workspacePath: join(directory, "repos", standalone.id),
    preparation: "ready_to_prepare",
  });
});

it("宿主机任意绝对路径可以直接绑定为项目工作区", async () => {
  const outside = mkdtempSync(join(tmpdir(), "project-source-outside-"));
  try {
    mkdirSync(join(outside, "docs"));
    writeFileSync(join(outside, "README.md"), "# 已有项目\n");
    const existing = createProject({ name: "Existing host project" }, owner);
    expect(previewProjectSource(existing.id, outside, "localmachine", owner)).toEqual({
      kind: "directory",
      path: resolve(outside),
    });
    expect(previewProjectSource(existing.id, outside, "container", owner)).toEqual({
      kind: "needs_remote",
    });
    updateProjectProfile(existing.id, { source: outside, environmentKind: "localmachine" }, owner);
    expect(getProjectProfile(existing.id, owner).workDirectory).toBe(resolve(outside));
    expect(getProjectRepoState(existing.id, owner)).toMatchObject({
      workspacePath: resolve(outside),
      preparation: "directory",
    });
    const root = resolveWorkspaceRoot(existing.id, undefined, owner);
    expect(root).toEqual({ kind: "workspace", path: resolve(outside), label: "Project 工作区" });
    const tree = await listWorkspaceTree(root, "");
    expect(tree.entries.map((entry) => entry.name)).toContain("README.md");
    expect(() =>
      updateProjectProfile(existing.id, { environmentKind: "container" }, owner),
    ).toThrow("此执行环境需要 Git URL");
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

it("HOME 为空时回退到系统账号主目录，无法确定主目录时拒绝展开", () => {
  const previous = process.env.HOME;
  try {
    process.env.HOME = "";
    expect(boundProjectPath("~")).toBe(userInfo().homedir);
    expect(expandSource("~/workspace", "/tmp/home")).toBe("/tmp/home/workspace");
    expect(expandSource("~", "/tmp/home")).toBe("/tmp/home");
    expect(expandSource("/abs/path", "")).toBe("/abs/path");
    expect(() => expandSource("~/workspace", "")).toThrow("无法确定当前用户主目录");
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  }
});

it("相对路径仍以托管根为基准，越界路径和不存在的绝对路径被拒", () => {
  expect(() => previewProjectSource(project.id, "../escape", "localmachine", owner)).toThrow(
    "相对路径必须位于 Sprout 仓库根目录内",
  );
  expect(() =>
    previewProjectSource(project.id, join(directory, "no-such-folder"), "localmachine", owner),
  ).toThrow("项目文件夹不存在或无法访问");
});

it("别人的 Project 在解析根时就被拒，看不到工作区是否存在", () => {
  const stranger = { userId: "workspace-stranger", requestId: "req_stranger" };
  expect(() => resolveWorkspaceRoot(project.id, chat.id, stranger)).toThrow();
});
