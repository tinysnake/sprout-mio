import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
const { ensureWorktreeEnvironment } = await import("../src/domain/environment");
const { updateProjectProfile } = await import("../src/domain/project-config");
const { acquireLease, getLease, releaseLease } = await import("../src/server/lease");
const { environmentHealth } = await import("../src/server/local-runtime");
const { containmentStatus } = await import("../src/server/local-sandbox");
const localAvailable = containmentStatus().available;
function skipWithoutContainment(label: string): boolean {
  if (localAvailable) return false;
  console.log(`SKIP ${label}: containment unavailable`);
  return true;
}
const { getExecution, requestExecution } = await import("../src/server/remote");
const { baseClonePath, worktreeRootFor } = await import("../src/server/worktree-provider");
const { gitBrokerLockPath } = await import("../src/server/git-broker");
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
      "INSERT INTO remote_tool_grant(id,secret_hash,user_id,project_id,chat_id,instance_id,run_id,issued_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?)",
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
      issuedAt + 3_600_000,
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

function createSourceRepo(): { path: string; commit: string } {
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
  const commit = execFileSync("git", ["-C", path, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  return { path, commit };
}

type Seed = {
  projectId: string;
  environmentId: string;
  chatId: string;
  sourcePath: string;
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
  const environmentId = ensureWorktreeEnvironment({ projectId, now });
  return {
    projectId,
    environmentId,
    chatId,
    sourcePath: source.path,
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
  const environmentId = ensureWorktreeEnvironment({ projectId: seed.projectId, now, slotKey });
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

function setRelease(projectId: string, release: string): void {
  sqlite
    .prepare("UPDATE project_profile SET environment_settings_json=? WHERE project_id=?")
    .run(JSON.stringify({ kind: "worktree", release }), projectId);
}

function codeIs(code: string) {
  return (error: unknown) => (error as { code?: string }).code === code;
}

test("two worktrees of one Project acquire and write in parallel", async () => {
  if (skipWithoutContainment("parallel worktrees")) return;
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

  const branches = execFileSync("git", ["-C", baseClonePath(a.projectId), "branch", "--list"], {
    encoding: "utf8",
  });
  assert.ok(branches.includes("sprout/"), "每个 worktree 都有自己的分支");
  release(a, generationA);
  release(b, generationB);
});

test("a second acquire of the same worktree is rejected while it is held", () => {
  if (skipWithoutContainment("second acquire")) return;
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
  if (skipWithoutContainment("dirty retention")) return;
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
  assert.equal(environmentHealth(target.environmentId).state, "ready");
  assert.ok(
    existsSync(join(worktreeRootFor(target.projectId, target.environmentId), "changed.txt")),
  );
  release(target, again);
});

test("an interrupted add or remove is repaired without leaving the broker lock held", () => {
  if (skipWithoutContainment("interrupted add/remove")) return;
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
  assert.equal(environmentHealth(target.environmentId).state, "ready");
  const branch = execFileSync(
    "git",
    ["-C", baseClonePath(target.projectId), "branch", "--list", "--format=%(refname:short)"],
    { encoding: "utf8" },
  );
  assert.ok(branch.includes(`sprout/${target.projectId}/${target.environmentId}`), "分支引用保留");
  release(target, again);
});

test("one base clone is keyed to one canonical source repository", () => {
  if (skipWithoutContainment("canonical base clone")) return;
  const seedValue = seed("worktree-source");
  const target = seedValue.target;
  const generation = acquire(target, 0);
  const released = release(target, generation);

  const other = createSourceRepo();
  sqlite
    .prepare('UPDATE repo_checkout SET path=?,source=?,"commit"=? WHERE project_id=?')
    .run(other.path, other.path, other.commit, target.projectId);
  assert.throws(() => acquire(target, released), codeIs("conflict"));
});

test("a shell in worktree A cannot edit worktree B or the base Git metadata", async () => {
  if (skipWithoutContainment("worktree shell confinement")) return;
  const seedValue = seed("worktree-fence");
  const a = seedValue.target;
  const b = extraTarget(seedValue, "worktree-b");
  const generationA = acquire(a, 0);
  const generationB = acquire(b, 0);
  const rootB = worktreeRootFor(b.projectId, b.environmentId);
  const base = baseClonePath(a.projectId);

  const escape = submit(
    a,
    { kind: "shell", command: `printf escaped > ${join(rootB, "escape.txt")}`, waitMs: 5000 },
    generationA,
  );
  const escaped = await waitForTerminal(a, escape.executionId);
  assert.equal(escaped.state, "failed", "沙箱必须拒绝写 sibling checkout");
  assert.equal(existsSync(join(rootB, "escape.txt")), false);

  const metadata = submit(
    a,
    { kind: "shell", command: "git status --porcelain", waitMs: 5000 },
    generationA,
  );
  const metadataView = await waitForTerminal(a, metadata.executionId);
  assert.equal(metadataView.state, "failed", "shell 不能直接读写 base .git，必须走 broker");

  const baseWrite = submit(
    a,
    { kind: "shell", command: `printf escaped > ${join(base, "escape")}`, waitMs: 5000 },
    generationA,
  );
  assert.equal((await waitForTerminal(a, baseWrite.executionId)).state, "failed");
  assert.equal(existsSync(join(base, "escape")), false);
  release(a, generationA);
  release(b, generationB);
});

test("worktree release policy keeps clean/dirty trees and removes when allowed", async () => {
  if (skipWithoutContainment("worktree release policy")) return;
  const seedValue = seed("worktree-release");
  const target = seedValue.target;
  const root = worktreeRootFor(target.projectId, target.environmentId);
  const base = baseClonePath(target.projectId);

  setRelease(target.projectId, "remove_if_clean");
  const first = acquire(target, 0);
  const write = submit(
    target,
    { kind: "file_write", path: "dirty.txt", content: "x", mode: "overwrite" },
    first,
  );
  assert.equal((await waitForTerminal(target, write.executionId)).state, "succeeded");
  const afterFirst = release(target, first);
  assert.equal(resource(target.environmentId).state, "retained", "dirty tree 不能静默删除");
  assert.equal(JSON.parse(resource(target.environmentId).providerRef).dirty, true);

  const second = acquire(target, afterFirst);
  const clean = submit(target, { kind: "shell", command: "rm -f dirty.txt", waitMs: 5000 }, second);
  assert.equal((await waitForTerminal(target, clean.executionId)).state, "succeeded");
  const afterSecond = release(target, second);
  assert.equal(resource(target.environmentId).state, "destroyed");
  assert.equal(existsSync(root), false);
  assert.ok(
    execFileSync(
      "git",
      [
        "-C",
        base,
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/sprout/${target.projectId}/${target.environmentId}`,
      ],
      {
        encoding: "utf8",
      },
    ) === "",
    "移除 worktree 后分支引用仍在",
  );

  const third = acquire(target, afterSecond);
  assert.equal(resource(target.environmentId).incarnation, 2);
  assert.equal(JSON.parse(resource(target.environmentId).providerRef).dirty, false);
  const afterThird = release(target, third);

  setRelease(target.projectId, "force_remove");
  const fourth = acquire(target, afterThird);
  const dirty = submit(
    target,
    { kind: "file_write", path: "force.txt", content: "x", mode: "overwrite" },
    fourth,
  );
  assert.equal((await waitForTerminal(target, dirty.executionId)).state, "succeeded");
  release(target, fourth);
  assert.equal(resource(target.environmentId).state, "destroyed");
  assert.equal(existsSync(root), false);
});
