import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vite-plus/test";
import type { RemoteOperation } from "../src/contracts/remote";

const root = mkdtempSync(join(tmpdir(), "worktree-provider-"));
process.env.DATABASE_URL = join(root, "worktree.sqlite");
process.env.SPROUT_ENVIRONMENT_ROOT = join(root, "environments");

const { ID_PREFIXES, newId } = await import("../src/contracts/ids");
const { sqlite } = await import("../src/db");
const { migrateDatabase } = await import("../src/db/migrate");
const { hashCredential } = await import("../src/domain/machine");
const { createWorkspaceEnvironment } = await import("../src/domain/environment");
const { updateProjectProfile } = await import("../src/domain/project-config");
const { acquireLease, getLease, listWorkspaceFacts, releaseLease } =
  await import("../src/server/lease");
const { environmentHealth, destroyLocalTarget } = await import("../src/server/local-runtime");
const { listProjectEnvironments } = await import("../src/server/environment-view");
const { getExecution, requestExecution } = await import("../src/server/remote");
const { worktreeHealthState, releaseWorktree, worktreeProjectRoot, worktreeRootFor } =
  await import("../src/server/worktree-provider");
const { gitBrokerLockPath } = await import("../src/server/git-broker");
const { evaluateWorkspaceCleanliness, reconcileRetainedWorkspaces } =
  await import("../src/server/workspace-retention");
const { destroyRetainedWorkspace } = await import("../src/server/lease");
const { createProject } = await import("../src/domain/project");
const { listCronRules, tickCronRules } = await import("../src/domain/automation");
const { ensureDefaultWorkspaceRetentionRules, WORKSPACE_RETENTION_RULE_NAME } =
  await import("../src/domain/workspace-retention-rule");
type AgentRemoteContext = import("../src/server/lease").AgentRemoteContext;

migrateDatabase();
const bootId = newId(ID_PREFIXES.boot);
const now = new Date();
sqlite
  .prepare(
    "INSERT INTO runtime_boot(id,started_at,phase,pid,app_version) VALUES (?,1,'ready',1,'test')",
  )
  .run(bootId);
sqlite
  .prepare(
    "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES ('owner','owner','owner@example.test',0,1,1)",
  )
  .run();

function actor(projectId: string, chatId: string): AgentRemoteContext {
  const issuedAt = Date.now();
  const profileId = newId(ID_PREFIXES.agentProfile);
  const instanceId = newId(ID_PREFIXES.instance);
  const runId = newId(ID_PREFIXES.run);
  sqlite
    .prepare("INSERT INTO agent_profile(id,name,created_by) VALUES (?,?,'owner')")
    .run(profileId, `Worktree ${instanceId}`);
  sqlite
    .prepare(
      "INSERT INTO project_member(project_id,agent_profile_id,added_by) VALUES (?,?,'owner')",
    )
    .run(projectId, profileId);
  sqlite
    .prepare("INSERT INTO chat_member(chat_id,member_kind,member_id) VALUES (?,'agent',?)")
    .run(chatId, profileId);
  sqlite
    .prepare("INSERT INTO agent_instance(id,agent_profile_id,chat_id,project_id) VALUES (?,?,?,?)")
    .run(instanceId, profileId, chatId, projectId);
  sqlite
    .prepare(
      "INSERT INTO agent_run(id,instance_id,chat_id,project_id,request_id,status,started_at,session_id) VALUES (?,?,?,?,?,'running',?,?)",
    )
    .run(
      runId,
      instanceId,
      chatId,
      projectId,
      newId(ID_PREFIXES.request),
      Math.floor(now.getTime() / 1000),
      randomBytes(16).toString("hex"),
    );
  const grantId = newId(ID_PREFIXES.remoteToolGrant);
  sqlite
    .prepare(
      "INSERT INTO remote_tool_grant(id,secret_hash,user_id,project_id,chat_id,instance_id,run_id,issued_at) VALUES (?,?,?,?,?,?,?,?)",
    )
    .run(
      grantId,
      hashCredential(randomBytes(32).toString("base64url")),
      "owner",
      projectId,
      chatId,
      instanceId,
      runId,
      issuedAt,
    );
  return {
    userId: "owner",
    projectId,
    chatId,
    instanceId,
    runId,
    grantId,
    bootId,
    now,
    requestId: newId(ID_PREFIXES.request),
  };
}

function createSourceRepo(): { path: string; commit: string; remotePath: string } {
  const remotePath = mkdtempSync(join(root, "remote-"));
  execFileSync("git", ["init", "-q", "--bare", remotePath]);
  const path = mkdtempSync(join(root, "source-"));
  execFileSync("git", ["init", "-q", "-b", "main", path]);
  writeFileSync(join(path, "README.md"), "base\n");
  execFileSync("git", ["-C", path, "add", "."]);
  execFileSync("git", [
    "-C",
    path,
    "-c",
    "user.email=test@example.test",
    "-c",
    "user.name=Test",
    "commit",
    "-q",
    "-m",
    "base",
  ]);
  execFileSync("git", ["-C", path, "remote", "add", "origin", remotePath]);
  execFileSync("git", ["-C", path, "push", "-q", "-u", "origin", "main"]);
  const commit = execFileSync("git", ["-C", path, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  return { path, commit, remotePath };
}

type Seed = {
  projectId: string;
  environmentId: string;
  chatId: string;
  sourcePath: string;
  remotePath: string;
  ctx: AgentRemoteContext;
  target: Focus;
};
type Focus = { projectId: string; environmentId: string; ctx: AgentRemoteContext };

function seed(name: string): Seed {
  const projectId = newId(ID_PREFIXES.project);
  const source = createSourceRepo();
  sqlite
    .prepare("INSERT INTO project(id,name,created_by) VALUES (?,?,'owner')")
    .run(projectId, name);
  sqlite
    .prepare(
      "INSERT INTO project_profile(project_id,environment_kind,environment_settings_json,environment_revision,updated_at) VALUES (?,'worktree','{}',1,1)",
    )
    .run(projectId);
  sqlite
    .prepare(
      "INSERT INTO repo_checkout(id,project_id,path,source_kind,source,ref,\"commit\",resolved_at,size_bytes,status) VALUES (?,?,?,'bound_copy',?,'main',?,?,1,'ready')",
    )
    .run(newId(ID_PREFIXES.repoCheckout), projectId, source.path, source.path, source.commit, 1);
  const chatId = newId(ID_PREFIXES.chat);
  sqlite
    .prepare(
      "INSERT INTO chat(id,project_id,kind,owner_kind,owner_id,created_by) VALUES (?,?,'crew','human','owner','owner')",
    )
    .run(chatId, projectId);
  const ctx = actor(projectId, chatId);
  const environmentId = createWorkspaceEnvironment({ projectId, kind: "worktree", now });
  return {
    projectId,
    environmentId,
    chatId,
    sourcePath: source.path,
    remotePath: source.remotePath,
    ctx,
    target: { projectId, environmentId, ctx },
  };
}

test("worktree 需要先配置 Git 仓库", () => {
  const projectId = newId(ID_PREFIXES.project);
  sqlite
    .prepare("INSERT INTO project(id,name,created_by) VALUES (?,?,'owner')")
    .run(projectId, "worktree-no-source");
  assert.throws(
    () =>
      updateProjectProfile(
        projectId,
        { environmentKind: "worktree" },
        { userId: "owner", requestId: newId(ID_PREFIXES.request) },
      ),
    /必须配置 Git remote 或工作目录/,
  );
});

function extraTarget(seed: Seed, slotKey: string): Focus {
  const environmentId = createWorkspaceEnvironment({
    projectId: seed.projectId,
    kind: "worktree",
    environmentId: slotKey,
    now,
  });
  return { projectId: seed.projectId, environmentId, ctx: seed.ctx };
}

function acquire(target: Focus, expectedGeneration: number): number {
  const mutation = acquireLease(
    {
      projectId: target.projectId,
      environmentId: target.environmentId,
      action: "acquire",
      expectedGeneration,
      requestId: newId(ID_PREFIXES.request),
    },
    target.ctx,
  );
  assert.equal(mutation.state, "completed");
  return mutation.completedGeneration!;
}

function release(target: Focus, expectedGeneration: number): number {
  const mutation = releaseLease(
    {
      projectId: target.projectId,
      environmentId: target.environmentId,
      action: "release",
      expectedGeneration,
      requestId: newId(ID_PREFIXES.request),
    },
    target.ctx,
  );
  assert.equal(mutation.state, "completed");
  return mutation.completedGeneration!;
}

function submit(target: Focus, operation: RemoteOperation, generation: number) {
  return requestExecution(
    {
      projectId: target.projectId,
      environmentId: target.environmentId,
      requestId: newId(ID_PREFIXES.request),
      authorizationGeneration: generation,
      operation,
    },
    target.ctx,
  );
}

async function waitForTerminal(target: Focus, executionId: string) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const view = getExecution(
      { projectId: target.projectId, environmentId: target.environmentId, executionId },
      target.ctx,
    );
    if (view.terminalAt !== null) return view;
    if (Date.now() > deadline) throw new Error(`执行 ${executionId} 未在 10s 内结束`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function resource(environmentId: string) {
  return sqlite
    .prepare(
      "SELECT incarnation,state,provider_ref AS providerRef FROM environment_resource WHERE environment_id=? ORDER BY incarnation DESC LIMIT 1",
    )
    .get(environmentId) as { incarnation: number; state: string; providerRef: string };
}

function codeIs(code: string) {
  return (error: unknown) => (error as { code?: string }).code === code;
}

test("two worktrees of one Project acquire and write in parallel", async () => {
  const seedValue = seed("worktree-parallel");
  const a = seedValue.target;
  const b = extraTarget(seedValue, "worktree-b");
  const generationA = acquire(a, 0);
  const generationB = acquire(b, 0);

  const writeA = submit(
    a,
    { kind: "shell", command: "printf a > a.txt", waitMs: 5000 },
    generationA,
  );
  const writeB = submit(
    b,
    { kind: "shell", command: "printf b > b.txt", waitMs: 5000 },
    generationB,
  );
  const [viewA, viewB] = await Promise.all([
    waitForTerminal(a, writeA.executionId),
    waitForTerminal(b, writeB.executionId),
  ]);
  assert.equal(viewA.state, "succeeded");
  assert.equal(viewB.state, "succeeded");

  const rootA = worktreeRootFor(a.projectId, a.environmentId);
  const rootB = worktreeRootFor(b.projectId, b.environmentId);
  assert.ok(existsSync(join(rootA, "a.txt")), "worktree A 写入自己的 checkout");
  assert.ok(existsSync(join(rootB, "b.txt")), "worktree B 写入自己的 checkout");
  assert.equal(existsSync(join(rootA, "b.txt")), false, "两个 checkout 互不覆盖");
  assert.equal(existsSync(join(rootB, "a.txt")), false, "两个 checkout 互不覆盖");

  const branches = execFileSync("git", ["-C", seedValue.sourcePath, "branch", "--list"], {
    encoding: "utf8",
  });
  assert.ok(branches.includes("sprout/"), "每个 worktree 都有自己的分支");
  assert.equal(
    existsSync(join(worktreeProjectRoot(a.projectId), "base.git")),
    false,
    "不创建隔离的 base.git",
  );
  release(a, generationA);
  release(b, generationB);
});

test("a second acquire of the same worktree is rejected while it is held", () => {
  const seedValue = seed("worktree-conflict");
  const generation = acquire(seedValue.target, 0);
  const other = actor(seedValue.projectId, seedValue.chatId);
  assert.throws(
    () =>
      acquireLease(
        {
          projectId: seedValue.projectId,
          environmentId: seedValue.environmentId,
          action: "acquire",
          expectedGeneration: generation,
          requestId: newId(ID_PREFIXES.request),
        },
        other,
      ),
    codeIs("lease_conflict"),
  );
  assert.equal(
    getLease(
      { projectId: seedValue.projectId, environmentId: seedValue.environmentId },
      seedValue.ctx,
    ).lease.state,
    "held",
  );
  release(seedValue.target, generation);
});

test("a retained dirty worktree reports dirty on the next acquire", async () => {
  const seedValue = seed("worktree-dirty");
  const target = seedValue.target;
  const generation = acquire(target, 0);
  const write = submit(
    target,
    { kind: "file_write", path: "changed.txt", content: "dirty", mode: "overwrite" },
    generation,
  );
  assert.equal((await waitForTerminal(target, write.executionId)).state, "succeeded");
  const afterRelease = release(target, generation);

  const retained = resource(target.environmentId);
  assert.equal(retained.state, "retained");
  assert.equal(JSON.parse(retained.providerRef).dirty, true);

  const again = acquire(target, afterRelease);
  const acquired = resource(target.environmentId);
  assert.equal(
    JSON.parse(acquired.providerRef).dirty,
    true,
    "再次 acquire 必须看到 retained 的脏内容",
  );
  assert.equal(environmentHealth(target.projectId, target.environmentId).state, "ready");
  assert.ok(
    existsSync(join(worktreeRootFor(target.projectId, target.environmentId), "changed.txt")),
  );
  release(target, again);
});

test("an interrupted add or remove is repaired without leaving the broker lock held", () => {
  const seedValue = seed("worktree-repair");
  const target = seedValue.target;
  const lockPath = gitBrokerLockPath(target.projectId);
  mkdirSync(join(process.env.SPROUT_ENVIRONMENT_ROOT!, target.projectId), { recursive: true });
  writeFileSync(
    lockPath,
    JSON.stringify({ pid: 999_999, startedAt: Date.now() - 120_000, token: "stale" }),
  );

  const generation = acquire(target, 0);
  assert.equal(existsSync(lockPath), false, "崩溃残留的 broker 锁必须被回收");
  const root = worktreeRootFor(target.projectId, target.environmentId);
  assert.ok(existsSync(root));

  const released = release(target, generation);
  assert.equal(existsSync(lockPath), false, "release 后 broker 锁必须释放");

  // Interrupted remove: the admin entry survives while the checkout is gone.
  rmSync(root, { recursive: true, force: true });
  const again = acquire(target, released);
  assert.ok(existsSync(root), "acquire 必须 prune 孤立 admin 记录并重建 checkout");
  assert.equal(environmentHealth(target.projectId, target.environmentId).state, "ready");
  const branch = execFileSync(
    "git",
    ["-C", seedValue.sourcePath, "branch", "--list", "--format=%(refname:short)"],
    { encoding: "utf8" },
  );
  assert.ok(branch.includes(`sprout/${target.projectId}/${target.environmentId}`), "分支引用保留");
  release(target, again);
});

test("a worktree linked to another source repository is rejected", () => {
  const seedValue = seed("worktree-source");
  const target = seedValue.target;
  const generation = acquire(target, 0);
  const released = release(target, generation);

  const other = createSourceRepo();
  sqlite
    .prepare('UPDATE repo_checkout SET path=?,source=?,"commit"=? WHERE project_id=?')
    .run(other.path, other.path, other.commit, target.projectId);
  assert.throws(() => acquire(target, released), codeIs("conflict"));
  assert.equal(existsSync(join(worktreeProjectRoot(target.projectId), "base.git")), false);
});

test("old providerRef rows without source repository metadata do not crash health or destroy", async () => {
  const seedValue = seed("worktree-legacy-ref");
  const target = seedValue.target;
  const generation = acquire(target, 0);
  const root = worktreeRootFor(target.projectId, target.environmentId);
  release(target, generation);
  const legacyRef = {
    kind: "worktree",
    projectId: target.projectId,
    baseClone: join(worktreeProjectRoot(target.projectId), "base.git"),
    branch: `sprout/${target.projectId}/${target.environmentId}`,
    realRoot: root,
  };
  assert.equal(worktreeHealthState(legacyRef).state, "missing");
  const outcome = releaseWorktree({
    projectId: target.projectId,
    environmentId: target.environmentId,
    policy: "force_remove",
    providerRef: legacyRef,
  });
  assert.equal(outcome.state, "destroyed");
  assert.equal(existsSync(root), false);
  assert.equal(environmentHealth(target.projectId, target.environmentId).state, "missing");
});

test("a worktree inherits origin and can fetch and push from inside", async () => {
  const seedValue = seed("worktree-origin");
  const target = seedValue.target;
  const generation = acquire(target, 0);
  const root = worktreeRootFor(target.projectId, target.environmentId);
  assert.equal(
    execFileSync("git", ["-C", root, "remote", "get-url", "origin"], { encoding: "utf8" }).trim(),
    seedValue.remotePath,
  );
  const pushed = submit(
    target,
    {
      kind: "shell",
      command: "git fetch -q origin && git push -q origin HEAD:refs/heads/worktree-push",
      waitMs: 5000,
    },
    generation,
  );
  assert.equal((await waitForTerminal(target, pushed.executionId)).state, "succeeded");
  const pushedRef = execFileSync(
    "git",
    ["--git-dir", seedValue.remotePath, "rev-parse", "--verify", "refs/heads/worktree-push"],
    { encoding: "utf8" },
  ).trim();
  assert.ok(pushedRef.length > 0, "worktree 内 push 到达临时 bare remote");
  assert.equal(existsSync(join(worktreeProjectRoot(target.projectId), "base.git")), false);
  release(target, generation);
});

test("a shell in worktree A runs directly on the host and keeps metadata usable", async () => {
  const seedValue = seed("worktree-host-shell");
  const a = seedValue.target;
  const b = extraTarget(seedValue, "worktree-b");
  const generationA = acquire(a, 0);
  const generationB = acquire(b, 0);
  const rootA = worktreeRootFor(a.projectId, a.environmentId);
  const rootB = worktreeRootFor(b.projectId, b.environmentId);

  const sibling = submit(
    a,
    { kind: "shell", command: `printf escaped > ${join(rootB, "escape.txt")}`, waitMs: 5000 },
    generationA,
  );
  assert.equal((await waitForTerminal(a, sibling.executionId)).state, "succeeded");
  assert.equal(existsSync(join(rootB, "escape.txt")), true);

  const outside = submit(
    a,
    {
      kind: "shell",
      command: `printf escaped > ${join(seedValue.sourcePath, "escape.txt")}`,
      waitMs: 5000,
    },
    generationA,
  );
  assert.equal((await waitForTerminal(a, outside.executionId)).state, "succeeded");
  assert.equal(existsSync(join(seedValue.sourcePath, "escape.txt")), true);

  const metadata = submit(
    a,
    { kind: "shell", command: "git status --porcelain", waitMs: 5000 },
    generationA,
  );
  const metadataView = await waitForTerminal(a, metadata.executionId);
  assert.equal(metadataView.state, "succeeded", "git status 必须可用");
  assert.ok(existsSync(join(rootA, ".git")), "worktree checkout 仍保留");
  release(a, generationA);
  release(b, generationB);
});

test("release keeps the worktree and explicit destroy removes it while preserving the branch", async () => {
  const seedValue = seed("worktree-release");
  const target = seedValue.target;
  const root = worktreeRootFor(target.projectId, target.environmentId);

  const first = acquire(target, 0);
  const write = submit(
    target,
    { kind: "file_write", path: "dirty.txt", content: "x", mode: "overwrite" },
    first,
  );
  assert.equal((await waitForTerminal(target, write.executionId)).state, "succeeded");
  const afterFirst = release(target, first);
  assert.equal(resource(target.environmentId).state, "retained");
  assert.equal(existsSync(root), true, "release 保留未提交改动");
  assert.equal(JSON.parse(resource(target.environmentId).providerRef).dirty, true);

  // 重新打开已有工作空间继续之前的改动。
  const second = acquire(target, afterFirst);
  assert.equal(existsSync(join(root, "dirty.txt")), true);
  release(target, second);
  destroyLocalTarget({ projectId: target.projectId, environmentId: target.environmentId }, now);
  assert.equal(resource(target.environmentId).state, "destroyed");
  assert.equal(existsSync(root), false);
  assert.ok(
    execFileSync(
      "git",
      [
        "-C",
        seedValue.sourcePath,
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/sprout/${target.projectId}/${target.environmentId}`,
      ],
      { encoding: "utf8" },
    ) === "",
    "移除 worktree 后分支引用仍在",
  );
});

test("a destroyed workspace is hidden from lists and comes back on the next acquire", () => {
  const seedValue = seed("worktree-retired");
  const target = seedValue.target;
  const generation = acquire(target, 0);
  const afterRelease = release(target, generation);
  const listed = () =>
    listWorkspaceFacts(target.projectId).workspaces.map((workspace) => workspace.environmentId);
  assert.deepEqual(listed(), [target.environmentId], "retained 工作空间仍然列出");
  assert.equal(
    listProjectEnvironments(target.projectId, {
      userId: "owner",
      requestId: newId(ID_PREFIXES.request),
    }).length,
    1,
  );

  destroyLocalTarget(target, now);
  assert.deepEqual(listed(), [], "已销毁的绑定不再出现在工作空间列表");
  assert.deepEqual(
    listProjectEnvironments(target.projectId, {
      userId: "owner",
      requestId: newId(ID_PREFIXES.request),
    }),
    [],
    "设置页的列表同样隐藏已销毁的绑定",
  );

  const again = acquire(target, afterRelease);
  assert.deepEqual(listed(), [target.environmentId], "同一 handle 重新 acquire 后回到列表");
  release(target, again);
});

test("worktree cleanliness uses git reality: untracked, unique commits, detached, missing", () => {
  const seedValue = seed("worktree-clean-check");
  const target = seedValue.target;
  const generation = acquire(target, 0);
  const root = worktreeRootFor(target.projectId, target.environmentId);
  const ref = () =>
    JSON.parse(resource(target.environmentId).providerRef) as Record<string, unknown>;
  assert.equal(evaluateWorkspaceCleanliness("worktree", ref()).state, "clean");

  writeFileSync(join(root, "untracked.txt"), "x");
  assert.deepEqual(evaluateWorkspaceCleanliness("worktree", ref()), {
    state: "dirty",
    reason: "working_tree_changes",
  });
  rmSync(join(root, "untracked.txt"));

  const commonDir = execFileSync(
    "git",
    ["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { encoding: "utf8" },
  ).trim();
  appendFileSync(join(commonDir, "info", "exclude"), "\nignored.txt\n");
  writeFileSync(join(root, "ignored.txt"), "x");
  assert.equal(
    evaluateWorkspaceCleanliness("worktree", ref()).state,
    "clean",
    "ignored 不算 dirty",
  );
  rmSync(join(root, "ignored.txt"));

  execFileSync(
    "git",
    [
      "-C",
      root,
      "-c",
      "user.email=t@t",
      "-c",
      "user.name=T",
      "commit",
      "--allow-empty",
      "-q",
      "-m",
      "unique",
    ],
    { encoding: "utf8" },
  );
  const unique = evaluateWorkspaceCleanliness("worktree", ref());
  assert.equal(unique.state, "dirty");
  assert.equal(unique.reason, "unique_commits");

  execFileSync("git", ["-C", root, "reset", "--hard", "HEAD~1"], { stdio: "ignore" });
  execFileSync("git", ["-C", root, "checkout", "-q", "--detach", "HEAD"], { stdio: "ignore" });
  assert.equal(evaluateWorkspaceCleanliness("worktree", ref()).state, "unknown");
  release(target, generation);

  const missing = { ...ref(), realRoot: join(root, "missing-dir") };
  assert.equal(evaluateWorkspaceCleanliness("worktree", missing).state, "unknown");
});

test("retained sweeper keeps one clean retained workspace per pool key and preserves dirty ones", () => {
  const seedValue = seed("worktree-pool-sweep");
  const a = seedValue.target;
  const b = extraTarget(seedValue, "worktree-pool-b");
  const c = extraTarget(seedValue, "worktree-pool-c");
  const gA = acquire(a, 0);
  const gB = acquire(b, 0);
  const gC = acquire(c, 0);
  writeFileSync(join(worktreeRootFor(c.projectId, c.environmentId), "dirty.txt"), "x");
  release(a, gA);
  release(b, gB);
  release(c, gC);
  const before = (id: string) => resource(id).state;
  assert.equal(before(a.environmentId), "retained");
  assert.equal(before(b.environmentId), "retained");
  assert.equal(before(c.environmentId), "retained");

  reconcileRetainedWorkspaces(now);
  const states = [a, b].map((t) => before(t.environmentId)).sort();
  assert.deepEqual(states, ["destroyed", "retained"], "两个 clean retained 只留一个");
  assert.equal(before(c.environmentId), "retained", "dirty retained 不被销毁");
  const events = sqlite
    .prepare(
      "SELECT count(*) AS n FROM diagnostic_event WHERE event='workspace.retained_pruned' AND project_id=?",
    )
    .get(seedValue.projectId) as { n: number };
  assert.equal(events.n, 1);
});

test("acquire without an environmentId reuses a clean retained workspace", () => {
  const seedValue = seed("worktree-pool-reuse");
  const target = seedValue.target;
  const generation = acquire(target, 0);
  const afterRelease = release(target, generation);
  const next = acquireLease(
    {
      projectId: seedValue.projectId,
      action: "acquire",
      expectedGeneration: afterRelease,
      requestId: newId(ID_PREFIXES.request),
    },
    seedValue.ctx,
  );
  assert.equal(next.state, "completed");
  assert.equal(next.environmentId, target.environmentId, "复用 clean retained handle");
  assert.equal(resource(target.environmentId).state, "ready");
  release(target, next.completedGeneration!);
});

test("workspace facts expose cleanliness and lost/unknown stay visible for investigation", () => {
  const seedValue = seed("worktree-cleanliness-view");
  const target = seedValue.target;
  const ownerCtx = { userId: "owner", requestId: newId(ID_PREFIXES.request) };
  const generation = acquire(target, 0);
  release(target, generation);

  const cleanFact = listWorkspaceFacts(target.projectId).workspaces.find(
    (workspace) => workspace.environmentId === target.environmentId,
  );
  assert.deepEqual(cleanFact?.cleanliness, { state: "clean", reason: null });
  const cleanView = listProjectEnvironments(target.projectId, ownerCtx).find(
    (environment) => environment.environmentId === target.environmentId,
  );
  assert.deepEqual(cleanView?.cleanliness, { state: "clean", reason: null });

  const root = worktreeRootFor(target.projectId, target.environmentId);
  writeFileSync(join(root, "dirty.txt"), "x");
  const dirtyFact = listWorkspaceFacts(target.projectId).workspaces.find(
    (workspace) => workspace.environmentId === target.environmentId,
  );
  assert.equal(dirtyFact?.cleanliness?.state, "dirty");
  assert.equal(dirtyFact?.cleanliness?.reason, "working_tree_changes");
  rmSync(join(root, "dirty.txt"));

  const unknownTarget = extraTarget(seedValue, "worktree-unknown");
  const unknownGeneration = acquire(unknownTarget, 0);
  release(unknownTarget, unknownGeneration);
  const unknownRef = JSON.parse(resource(unknownTarget.environmentId).providerRef) as Record<
    string,
    unknown
  >;
  sqlite
    .prepare(
      "UPDATE environment_resource SET provider_ref=? WHERE project_id=? AND environment_id=?",
    )
    .run(
      JSON.stringify({ ...unknownRef, realRoot: join(root, "missing-dir") }),
      target.projectId,
      unknownTarget.environmentId,
    );
  const unknownFact = listWorkspaceFacts(target.projectId).workspaces.find(
    (workspace) => workspace.environmentId === unknownTarget.environmentId,
  );
  assert.deepEqual(unknownFact?.cleanliness, { state: "unknown", reason: "root_missing" });
  assert.ok(
    listProjectEnvironments(target.projectId, ownerCtx).some(
      (environment) => environment.environmentId === unknownTarget.environmentId,
    ),
    "unknown retained 工作空间仍然出现在列表",
  );

  sqlite
    .prepare("UPDATE environment_resource SET state='lost' WHERE project_id=? AND environment_id=?")
    .run(target.projectId, target.environmentId);
  const lostFact = listWorkspaceFacts(target.projectId).workspaces.find(
    (workspace) => workspace.environmentId === target.environmentId,
  );
  assert.equal(lostFact?.resourceState, "lost");
  assert.equal(lostFact?.cleanliness, null);
  const lostView = listProjectEnvironments(target.projectId, ownerCtx).find(
    (environment) => environment.environmentId === target.environmentId,
  );
  assert.equal(lostView?.resource?.state, "lost");

  reconcileRetainedWorkspaces(now);
  assert.equal(resource(target.environmentId).state, "lost", "sweeper 不销毁 lost");
  assert.equal(resource(unknownTarget.environmentId).state, "retained", "sweeper 不销毁 unknown");
});

test("destroyRetainedWorkspace destroys a free retained worktree only with confirm and records an audit event", () => {
  const seedValue = seed("worktree-agent-destroy");
  const target = seedValue.target;
  const generation = acquire(target, 0);
  assert.throws(
    () =>
      destroyRetainedWorkspace(
        {
          projectId: target.projectId,
          environmentId: target.environmentId,
          action: "destroy",
          requestId: newId(ID_PREFIXES.request),
          confirm: true,
        },
        target.ctx,
      ),
    (error: unknown) => (error as { code?: string }).code === "conflict",
    "持有中的租约不能销毁",
  );
  release(target, generation);
  const root = worktreeRootFor(target.projectId, target.environmentId);
  const result = destroyRetainedWorkspace(
    {
      projectId: target.projectId,
      environmentId: target.environmentId,
      action: "destroy",
      requestId: newId(ID_PREFIXES.request),
      confirm: true,
    },
    target.ctx,
  );
  assert.equal(result.destroyed, true);
  assert.equal(resource(target.environmentId).state, "destroyed");
  assert.equal(existsSync(root), false, "销毁删除 worktree 检出");
  assert.equal(
    execFileSync(
      "git",
      [
        "-C",
        seedValue.sourcePath,
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/sprout/${target.projectId}/${target.environmentId}`,
      ],
      { encoding: "utf8" },
    ),
    "",
    "销毁保留分支",
  );
  const events = sqlite
    .prepare(
      "SELECT count(*) AS n FROM diagnostic_event WHERE event='workspace.retained_destroyed' AND project_id=?",
    )
    .get(target.projectId) as { n: number };
  assert.equal(events.n, 1);
  assert.equal(
    listWorkspaceFacts(target.projectId).workspaces.some(
      (workspace) => workspace.environmentId === target.environmentId,
    ),
    false,
  );
  assert.throws(
    () =>
      destroyRetainedWorkspace(
        {
          projectId: target.projectId,
          environmentId: target.environmentId,
          action: "destroy",
          requestId: newId(ID_PREFIXES.request),
          confirm: true,
        },
        target.ctx,
      ),
    (error: unknown) => (error as { code?: string }).code === "conflict",
    "已销毁的工作空间不可重复销毁",
  );
});

test("projects get a default five-day retention cron rule targeting the assistant, backfilled idempotently", () => {
  sqlite
    .prepare(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES ('step5-owner','step5-owner','step5@example.test',0,1,1)",
    )
    .run();
  const ownerCtx = { userId: "step5-owner", requestId: newId(ID_PREFIXES.request) };
  const project = createProject({ name: "step5 default rule" }, ownerCtx);
  const rule = listCronRules(project.id, ownerCtx).find(
    (item) => item.name === WORKSPACE_RETENTION_RULE_NAME,
  );
  assert.ok(rule, "新项目自动获得默认巡检规则");
  assert.equal(rule.enabled, true);
  assert.equal(rule.expression, "0 9 */5 * *");
  assert.equal(rule.timezone, "UTC");
  assert.ok(rule.nextAt);
  assert.deepEqual(rule.action, { kind: "dm_agent", agentProfileId: project.leadProfileId });
  assert.match(rule.instruction, /sprout_lease_list/);
  assert.match(rule.instruction, /sprout_approval_create/);
  assert.match(rule.instruction, /sprout_lease_destroy/);
  assert.match(rule.instruction, /需进一步排查/);

  const fired = tickCronRules(new Date(rule.nextAt!));
  const receipt = fired.find((trigger) => trigger.ruleId === rule.id);
  assert.ok(receipt, "默认规则到点触发");
  assert.equal(receipt.decision, "accepted");
  if (receipt.decision === "accepted") {
    const message = sqlite
      .prepare("SELECT chat_id, body FROM message WHERE id=?")
      .get(receipt.messageId) as { chat_id: string; body: string };
    const chat = sqlite.prepare("SELECT kind FROM chat WHERE id=?").get(message.chat_id) as {
      kind: string;
    };
    assert.equal(chat.kind, "dm", "默认规则投递给小助理 DM");
    assert.match(message.body, /sprout_lease_list/);
  }

  sqlite
    .prepare("UPDATE webhook_rule SET name='已归档巡检' WHERE project_id=? AND source='cron'")
    .run(project.id);
  assert.equal(ensureDefaultWorkspaceRetentionRules(now), 1, "已有项目启动时回填缺失的默认规则");
  assert.equal(ensureDefaultWorkspaceRetentionRules(now), 0, "回填幂等");
  assert.equal(
    listCronRules(project.id, ownerCtx).filter(
      (item) => item.name === WORKSPACE_RETENTION_RULE_NAME,
    ).length,
    1,
  );
});
