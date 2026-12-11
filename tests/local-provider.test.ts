import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vite-plus/test";
import type { RemoteOperation } from "../src/contracts/remote";

const root = mkdtempSync(join(tmpdir(), "local-provider-"));
process.env.DATABASE_URL = join(root, "local.sqlite");
process.env.SPROUT_ENVIRONMENT_ROOT = join(root, "environments");

const { ID_PREFIXES, newId } = await import("../src/contracts/ids");
const { sqlite } = await import("../src/db");
const { migrateDatabase } = await import("../src/db/migrate");
const { hashCredential } = await import("../src/domain/machine");
const { localEnvironmentId, remoteEnvironmentId } = await import("../src/domain/environment");
const { acquireLease, getLease, releaseLease } = await import("../src/server/lease");
const { environmentHealth } = await import("../src/server/local-runtime");
const { containmentStatus } = await import("../src/server/local-sandbox");
const localAvailable = containmentStatus().available;
function skipWithoutContainment(label: string): boolean {
  if (localAvailable) return false;
  console.log(`SKIP ${label}: containment unavailable`);
  return true;
}
const { updateProjectProfile } = await import("../src/domain/project-config");
const { getProjectEnvironment, listProjectEnvironments, releaseProjectEnvironment } =
  await import("../src/server/environment-view");
const { getExecution, requestExecution } = await import("../src/server/remote");
type AgentRemoteContext = import("../src/server/lease").AgentRemoteContext;
type Seed = {
  projectId: string;
  environmentId: string;
  ctx: AgentRemoteContext;
};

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
  const profileId = newId(ID_PREFIXES.agentProfile);
  const instanceId = newId(ID_PREFIXES.instance);
  const runId = newId(ID_PREFIXES.run);
  sqlite
    .prepare("INSERT INTO agent_profile(id,name,created_by) VALUES (?,?,'owner')")
    .run(profileId, `Local ${instanceId}`);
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
      now.getTime(),
      now.getTime() + 3_600_000,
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

/** 每个用例一个 Project：本机 target 的 root 按 Project 隔离，互不影响。 */
function seed(name: string): Seed {
  const projectId = newId(ID_PREFIXES.project);
  sqlite
    .prepare("INSERT INTO project(id,name,created_by) VALUES (?,?,'owner')")
    .run(projectId, name);
  sqlite
    .prepare(
      "INSERT INTO project_profile(project_id,environment_kind,environment_settings_json,environment_revision,updated_at) VALUES (?,'localmachine','{}',1,1)",
    )
    .run(projectId);
  const chatId = newId(ID_PREFIXES.chat);
  sqlite
    .prepare(
      "INSERT INTO chat(id,project_id,kind,owner_kind,owner_id,created_by) VALUES (?,?,'crew','human','owner','owner')",
    )
    .run(chatId, projectId);
  return {
    projectId,
    environmentId: localEnvironmentId(projectId),
    ctx: actor(projectId, chatId),
  };
}

function leaseOf(seed: Seed) {
  return getLease({ projectId: seed.projectId, environmentId: seed.environmentId }, seed.ctx).lease;
}

function acquire(seed: Seed, expectedGeneration: number): number {
  const mutation = acquireLease(
    {
      projectId: seed.projectId,
      environmentId: seed.environmentId,
      action: "acquire",
      expectedGeneration,
      requestId: newId(ID_PREFIXES.request),
    },
    seed.ctx,
  );
  assert.equal(mutation.state, "completed");
  return mutation.completedGeneration!;
}

function release(seed: Seed, expectedGeneration: number): number {
  const mutation = releaseLease(
    {
      projectId: seed.projectId,
      environmentId: seed.environmentId,
      action: "release",
      expectedGeneration,
      requestId: newId(ID_PREFIXES.request),
    },
    seed.ctx,
  );
  assert.equal(mutation.state, "completed");
  return mutation.completedGeneration!;
}

function submit(seed: Seed, operation: RemoteOperation, authorizationGeneration: number) {
  return requestExecution(
    {
      projectId: seed.projectId,
      environmentId: seed.environmentId,
      requestId: newId(ID_PREFIXES.request),
      authorizationGeneration,
      operation,
    },
    seed.ctx,
  );
}

async function waitForState(seed: Seed, executionId: string, state: string) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const view = getExecution(
      { projectId: seed.projectId, environmentId: seed.environmentId, executionId },
      seed.ctx,
    );
    if (view.state === state) return view;
    if (Date.now() > deadline) throw new Error(`执行 ${executionId} 未进入 ${state}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitForTerminal(seed: Seed, executionId: string) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const view = getExecution(
      { projectId: seed.projectId, environmentId: seed.environmentId, executionId },
      seed.ctx,
    );
    if (view.terminalAt !== null) return view;
    if (Date.now() > deadline) throw new Error(`执行 ${executionId} 未在 10s 内结束`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function codeIs(code: string) {
  return (error: unknown) => (error as { code?: string }).code === code;
}

function resourceRows(seed: Seed) {
  return sqlite
    .prepare(
      "SELECT incarnation,state,provider_ref AS providerRef FROM environment_resource WHERE environment_id=? ORDER BY incarnation",
    )
    .all(seed.environmentId) as Array<{ incarnation: number; state: string; providerRef: string }>;
}

test("acquire 建 root、认领 boundary、写 resource，release 保留目录并可复用", () => {
  if (skipWithoutContainment("acquire/release local target")) return;
  const seed = seedProject();
  const generation = acquire(seed, 0);
  assert.equal(leaseOf(seed).state, "held");
  assert.equal(leaseOf(seed).machineId, null);

  const root = join(process.env.SPROUT_ENVIRONMENT_ROOT!, seed.projectId, seed.environmentId);
  assert.ok(existsSync(root), "acquire 必须建出 managed root");

  const boundary = sqlite
    .prepare(
      "SELECT host_id AS hostId,boundary_key AS boundaryKey FROM environment_boundary WHERE environment_id=?",
    )
    .get(seed.environmentId) as { hostId: string; boundaryKey: string };
  assert.equal(boundary.boundaryKey, realpathSync(root));
  const resources = resourceRows(seed);
  assert.deepEqual(
    resources.map((row) => [row.incarnation, row.state]),
    [[1, "ready"]],
  );
  const leaseIncarnation = sqlite
    .prepare("SELECT incarnation FROM environment_lease WHERE project_id=? AND environment_id=?")
    .get(seed.projectId, seed.environmentId) as { incarnation: number };
  assert.equal(leaseIncarnation.incarnation, 1);

  const freed = release(seed, generation);
  assert.equal(leaseOf(seed).state, "free");
  assert.ok(existsSync(root), "默认 release 策略是 retain，目录保留");
  assert.deepEqual(
    resourceRows(seed).map((row) => row.state),
    ["retained"],
  );

  const again = acquire(seed, freed);
  assert.equal(leaseOf(seed).state, "held");
  assert.deepEqual(
    resourceRows(seed).map((row) => [row.incarnation, row.state]),
    [[1, "ready"]],
    "retained resource 复用同一个 incarnation",
  );
  release(seed, again);
});

test("shell / file / process 走同一份 remote operation 契约，路径逃逸 fail closed", async () => {
  if (skipWithoutContainment("remote operations")) return;
  const seed = seedProject();
  const generation = acquire(seed, 0);

  const shell = submit(
    seed,
    { kind: "shell", command: "printf 'hello'", waitMs: 5000 },
    generation,
  );
  const shellView = await waitForTerminal(seed, shell.executionId);
  assert.equal(shellView.state, "succeeded");
  assert.equal(shellView.operation.kind, "shell");
  assert.equal((shellView.result as { stdout?: string } | undefined)?.stdout, "hello");

  const written = submit(
    seed,
    { kind: "file_write", path: "notes/a.txt", content: "abc", mode: "overwrite" },
    generation,
  );
  assert.equal((await waitForTerminal(seed, written.executionId)).state, "succeeded");
  const read = submit(
    seed,
    { kind: "file_read", path: "notes/a.txt", maxBytes: 65536 },
    generation,
  );
  const readView = await waitForTerminal(seed, read.executionId);
  assert.equal((readView.result as { content?: string } | undefined)?.content, "abc");

  assert.throws(
    () => submit(seed, { kind: "file_read", path: "../secret", maxBytes: 1024 }, generation),
    codeIs("directory_unavailable"),
  );
  assert.throws(
    () => submit(seed, { kind: "file_read", path: "/etc/passwd", maxBytes: 1024 }, generation),
    codeIs("directory_unavailable"),
  );
  assert.throws(
    () =>
      submit(seed, { kind: "shell", cwd: "../../etc", command: "pwd", waitMs: 1000 }, generation),
    codeIs("directory_unavailable"),
  );

  const long = submit(seed, { kind: "shell", command: "sleep 30", waitMs: 100 }, generation);
  await waitForState(seed, long.executionId, "running");
  const list = submit(seed, { kind: "process_list", limit: 50 }, generation);
  const listView = await waitForTerminal(seed, list.executionId);
  const items =
    (listView.result as { items?: Array<{ pid: number; command: string }> } | undefined)?.items ??
    [];
  const pid = items.find((item) => item.command.includes("sleep 30"))?.pid;
  assert.ok(pid, "process_list 必须看到本机执行");
  const signal = submit(seed, { kind: "process_signal", pid, signal: "TERM" }, generation);
  const signalView = await waitForTerminal(seed, signal.executionId);
  assert.equal((signalView.result as { delivered?: boolean } | undefined)?.delivered, true);

  release(seed, generation);
});

test("missing incarnation 不继承旧授权，重新 acquire 才开新 incarnation", async () => {
  if (skipWithoutContainment("missing incarnation")) return;
  const seed = seedProject();
  const generation = acquire(seed, 0);
  sqlite
    .prepare(
      "UPDATE environment_resource SET state='lost' WHERE environment_id=? AND incarnation=1",
    )
    .run(seed.environmentId);

  assert.equal(environmentHealth(seed.environmentId).state, "missing");
  assert.throws(
    () =>
      submit(
        seed,
        { kind: "file_write", path: "a.txt", content: "x", mode: "overwrite" },
        generation,
      ),
    codeIs("directory_unavailable"),
  );

  const freed = release(seed, generation);
  const again = acquire(seed, freed);
  assert.deepEqual(
    resourceRows(seed).map((row) => [row.incarnation, row.state]),
    [
      [1, "lost"],
      [2, "ready"],
    ],
  );
  const leaseIncarnation = sqlite
    .prepare("SELECT incarnation FROM environment_lease WHERE project_id=? AND environment_id=?")
    .get(seed.projectId, seed.environmentId) as { incarnation: number };
  assert.equal(leaseIncarnation.incarnation, 2);
  assert.equal(environmentHealth(seed.environmentId).state, "ready");
  release(seed, again);
});

test("containment 不可用时 acquire 拒绝且 lease 保持 free", () => {
  const seed = seedProject();
  const previous = process.env.SPROUT_SANDBOX_EXEC;
  process.env.SPROUT_SANDBOX_EXEC = join(root, "missing-sandbox-exec");
  try {
    assert.notEqual(
      environmentHealth(seed.environmentId).state,
      "ready",
      "containment 不可用时不能报告 ready",
    );
    assert.throws(() => acquire(seed, 0), codeIs("machine_unavailable"));
    const row = sqlite
      .prepare("SELECT state FROM environment_lease WHERE project_id=? AND environment_id=?")
      .get(seed.projectId, seed.environmentId) as { state?: string } | undefined;
    assert.equal(row, undefined, "失败的 acquire 不能改动旧 lease 状态");
  } finally {
    if (previous === undefined) delete process.env.SPROUT_SANDBOX_EXEC;
    else process.env.SPROUT_SANDBOX_EXEC = previous;
  }
});

test("release 先 drain 本机进程，证不出空就不放行", async () => {
  if (skipWithoutContainment("release drain")) return;
  const seed = seedProject();
  const generation = acquire(seed, 0);
  const long = submit(seed, { kind: "shell", command: "sleep 30", waitMs: 200 }, generation);
  await waitForState(seed, long.executionId, "running");
  const row = sqlite
    .prepare("SELECT pid,process_group_id AS pgid FROM local_execution WHERE id=?")
    .get(long.executionId) as { pid: number; pgid: number };
  assert.ok(row.pid > 0);

  release(seed, generation);
  assert.equal(leaseOf(seed).state, "free");
  const alive = sqlite
    .prepare(
      "SELECT terminal_at AS terminalAt,failure_reason AS reason FROM local_execution WHERE id=?",
    )
    .get(long.executionId) as { terminalAt: number | null; reason: string | null };
  assert.ok(alive.terminalAt, "release 必须把在跑的执行收尾");
  assert.equal(alive.reason, "cancelled");
  assert.equal(environmentHealth(seed.environmentId).state, "ready");
});

test("Project 切到 localmachine 时建出唯一本机 target，重复切换不新建", () => {
  const projectId = newId(ID_PREFIXES.project);
  sqlite
    .prepare("INSERT INTO project(id,name,created_by) VALUES (?,?,'owner')")
    .run(projectId, "switch-kind");
  updateProjectProfile(
    projectId,
    { environmentKind: "localmachine" },
    { userId: "owner", requestId: newId(ID_PREFIXES.request) },
  );
  updateProjectProfile(
    projectId,
    { environmentKind: "localmachine" },
    { userId: "owner", requestId: newId(ID_PREFIXES.request) },
  );
  const bindings = sqlite
    .prepare(
      "SELECT environment_id AS environmentId,kind FROM project_environment WHERE project_id=? AND retired_at IS NULL",
    )
    .all(projectId) as Array<{ environmentId: string; kind: string }>;
  assert.deepEqual(bindings, [
    { environmentId: localEnvironmentId(projectId), kind: "localmachine" },
  ]);
  const host = sqlite
    .prepare("SELECT machine_id AS machineId FROM environment_host WHERE scope='local'")
    .get() as { machineId: string | null };
  assert.equal(host.machineId, null);
});

test("切换环境类型时 retire 旧绑定并建出新类型 target", () => {
  const projectId = newId(ID_PREFIXES.project);
  sqlite
    .prepare("INSERT INTO project(id,name,created_by) VALUES (?,?,'owner')")
    .run(projectId, "switch-retire");
  const ctx = { userId: "owner", requestId: newId(ID_PREFIXES.request) };
  updateProjectProfile(projectId, { environmentKind: "localmachine" }, ctx);
  updateProjectProfile(projectId, { environmentKind: "container" }, ctx);
  const rows = sqlite
    .prepare(
      "SELECT kind,active_kind AS activeKind,retired_at AS retiredAt FROM project_environment WHERE project_id=? ORDER BY kind",
    )
    .all(projectId) as Array<{ kind: string; activeKind: string | null; retiredAt: number | null }>;
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { kind: "container", activeKind: "container", retiredAt: null });
  assert.equal(rows[1]!.kind, "localmachine");
  assert.equal(rows[1]!.activeKind, null);
  assert.ok(rows[1]!.retiredAt, "旧绑定必须带 retired_at");
});

test("切回原环境类型时复用原 environment 并重新激活绑定", () => {
  const projectId = newId(ID_PREFIXES.project);
  sqlite
    .prepare("INSERT INTO project(id,name,created_by) VALUES (?,?,'owner')")
    .run(projectId, "switch-reuse");
  const ctx = { userId: "owner", requestId: newId(ID_PREFIXES.request) };
  updateProjectProfile(projectId, { environmentKind: "localmachine" }, ctx);
  const localId = localEnvironmentId(projectId);
  updateProjectProfile(projectId, { environmentKind: "container" }, ctx);
  updateProjectProfile(projectId, { environmentKind: "localmachine" }, ctx);
  const rows = sqlite
    .prepare(
      "SELECT environment_id AS environmentId,kind FROM project_environment WHERE project_id=? AND retired_at IS NULL",
    )
    .all(projectId) as Array<{ environmentId: string; kind: string }>;
  assert.deepEqual(rows, [{ environmentId: localId, kind: "localmachine" }]);
});

test("切回 remote_machine 时重新激活 Machine 环境绑定", () => {
  const projectId = newId(ID_PREFIXES.project);
  const machineId = newId(ID_PREFIXES.machine);
  sqlite
    .prepare("INSERT INTO project(id,name,created_by) VALUES (?,?,'owner')")
    .run(projectId, "switch-remote");
  sqlite
    .prepare(
      "INSERT INTO machine(id,name,root_directory,created_by,created_at,updated_at) VALUES (?,?,NULL,'owner',1,1)",
    )
    .run(machineId, "switch machine");
  sqlite
    .prepare(
      "INSERT INTO project_machine(project_id,machine_id,description,created_by,revision,created_at,updated_at) VALUES (?,?,?, 'owner',1,1,1)",
    )
    .run(projectId, machineId, "switch machine");
  const ctx = { userId: "owner", requestId: newId(ID_PREFIXES.request) };
  updateProjectProfile(projectId, { environmentKind: "remote_machine" }, ctx);
  const remoteId = remoteEnvironmentId(projectId, machineId);
  updateProjectProfile(projectId, { environmentKind: "localmachine" }, ctx);
  updateProjectProfile(projectId, { environmentKind: "remote_machine" }, ctx);
  const rows = sqlite
    .prepare(
      "SELECT environment_id AS environmentId,kind FROM project_environment WHERE project_id=? AND retired_at IS NULL",
    )
    .all(projectId) as Array<{ environmentId: string; kind: string }>;
  assert.deepEqual(rows, [{ environmentId: remoteId, kind: "remote_machine" }]);
});

test("租约未释放时拒绝切换环境类型", () => {
  if (skipWithoutContainment("switch lease guard")) return;
  const seed = seedProject();
  const generation = acquire(seed, 0);
  assert.throws(
    () =>
      updateProjectProfile(
        seed.projectId,
        { environmentKind: "container" },
        { userId: "owner", requestId: newId(ID_PREFIXES.request) },
      ),
    /持有租约/,
  );
  release(seed, generation);
});

test("环境读模型列出 lease/resource，释放资源前要求租约空闲", () => {
  if (skipWithoutContainment("environment view")) return;
  const seed = seedProject();
  const ctx = { userId: "owner", requestId: newId(ID_PREFIXES.request) };
  const generation = acquire(seed, 0);
  assert.throws(
    () =>
      releaseProjectEnvironment(
        { projectId: seed.projectId, environmentId: seed.environmentId, policy: "keep" },
        ctx,
      ),
    /持有租约/,
  );
  release(seed, generation);
  const list = listProjectEnvironments(seed.projectId, ctx);
  assert.equal(list.length, 1);
  assert.equal(list[0]!.lease?.state, "free");
  assert.equal(list[0]!.resource?.state, "retained");
  const detail = getProjectEnvironment(seed.projectId, seed.environmentId, ctx);
  assert.equal(detail.environmentId, seed.environmentId);
  const released = releaseProjectEnvironment(
    { projectId: seed.projectId, environmentId: seed.environmentId, policy: "keep" },
    ctx,
  );
  assert.equal(released.policy, "keep");
  assert.equal(
    getProjectEnvironment(seed.projectId, seed.environmentId, ctx).resource?.state,
    "retained",
  );
});

test("file_write 不沿中间符号链接在 root 外建目录", async () => {
  if (skipWithoutContainment("symlink escape")) return;
  const seed = seedProject();
  const generation = acquire(seed, 0);
  const root = join(process.env.SPROUT_ENVIRONMENT_ROOT!, seed.projectId, seed.environmentId);
  const outside = join(process.env.SPROUT_ENVIRONMENT_ROOT!, seed.projectId, "outside");
  mkdirSync(outside, { recursive: true });
  symlinkSync(outside, join(root, "link"));

  const write = submit(
    seed,
    { kind: "file_write", path: "link/new/file.txt", content: "x", mode: "overwrite" },
    generation,
  );
  const view = await waitForTerminal(seed, write.executionId);
  assert.equal(view.state, "failed");
  assert.equal(existsSync(join(outside, "new")), false, "不能在 root 外建目录");
  release(seed, generation);
});

test("shell 不继承 supervisor 的敏感环境变量", async () => {
  if (skipWithoutContainment("shell env")) return;
  const seed = seedProject();
  const generation = acquire(seed, 0);
  const previous = process.env.SPROUT_TEST_SECRET;
  process.env.SPROUT_TEST_SECRET = "must-not-leak";
  try {
    const env = submit(seed, { kind: "shell", command: "env", waitMs: 5000 }, generation);
    const view = await waitForTerminal(seed, env.executionId);
    assert.equal(view.state, "succeeded");
    const stdout = (view.result as { stdout?: string } | undefined)?.stdout ?? "";
    assert.ok(!stdout.includes("SPROUT_TEST_SECRET"), "shell 不能继承 supervisor 密钥");
    assert.ok(stdout.includes("HOME="), "shell 仍需要最小环境");
  } finally {
    if (previous === undefined) delete process.env.SPROUT_TEST_SECRET;
    else process.env.SPROUT_TEST_SECRET = previous;
  }
  release(seed, generation);
});

function seedProject(): Seed {
  return seed(`local-${Math.random().toString(16).slice(2, 8)}`);
}
