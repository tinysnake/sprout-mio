import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vite-plus/test";
import type { RemoteOperation } from "../src/contracts/remote";

const root = mkdtempSync(join(tmpdir(), "container-provider-"));
const dockerState = join(root, "docker");
process.env.DATABASE_URL = join(root, "container.sqlite");
process.env.SPROUT_ENVIRONMENT_ROOT = join(root, "environments");
process.env.SPROUT_DOCKER_BIN = join(import.meta.dirname, "fixtures", "fake-docker.mjs");
process.env.SPROUT_FAKE_DOCKER_STATE = dockerState;
const IMAGE = "registry.example.test/sprout-runtime";
const DIGEST = "a".repeat(64);
process.env.SPROUT_CONTAINER_IMAGE = `${IMAGE}@sha256:${DIGEST}`;
chmodSync(process.env.SPROUT_DOCKER_BIN, 0o755);

const { ID_PREFIXES, newId } = await import("../src/contracts/ids");
const { sqlite } = await import("../src/db");
const { migrateDatabase } = await import("../src/db/migrate");
const { hashCredential } = await import("../src/domain/machine");
const { createWorkspaceEnvironment } = await import("../src/domain/environment");
const { getProjectProfile, updateProjectProfile } = await import("../src/domain/project-config");
const { acquireLease, createLeaseCleanupPlan, getLease, releaseLease, listWorkspaceLeases } =
  await import("../src/server/lease");
const { containerHealth, containerProcessList, destroyContainerTarget } =
  await import("../src/server/container-provider");
const { getExecution, requestExecution } = await import("../src/server/remote");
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
    .run(profileId, `Container ${instanceId}`);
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

function settingsJson(
  overrides: {
    uid?: number;
    gid?: number;
    pidsLimit?: number;
    network?: "none" | "egress";
    workDirectory?: string;
  } = {},
): string {
  return JSON.stringify({
    kind: "container",
    container: {
      uid: overrides.uid ?? 1000,
      gid: overrides.gid ?? 1000,
      pidsLimit: overrides.pidsLimit ?? 64,
      ...(overrides.network === undefined ? {} : { network: overrides.network }),
      workDirectory: overrides.workDirectory ?? ".",
    },
  });
}

type Focus = { projectId: string; environmentId: string; ctx: AgentRemoteContext };
type Seed = Focus & { chatId: string };

function seedProject(name: string): { projectId: string; chatId: string; ctx: AgentRemoteContext } {
  const projectId = newId(ID_PREFIXES.project);
  sqlite
    .prepare("INSERT INTO project(id,name,created_by) VALUES (?,?,'owner')")
    .run(projectId, name);
  sqlite
    .prepare(
      "INSERT INTO project_profile(project_id,environment_kind,environment_settings_json,environment_revision,updated_at) VALUES (?,'container',?,1,1)",
    )
    .run(projectId, settingsJson());
  const chatId = newId(ID_PREFIXES.chat);
  sqlite
    .prepare(
      "INSERT INTO chat(id,project_id,kind,owner_kind,owner_id,created_by) VALUES (?,?,'crew','human','owner','owner')",
    )
    .run(chatId, projectId);
  const ctx = actor(projectId, chatId);
  return { projectId, chatId, ctx };
}

function seed(name: string): Seed {
  const base = seedProject(name);
  const environmentId = createWorkspaceEnvironment({
    projectId: base.projectId,
    kind: "container",
    now,
  });
  return { ...base, environmentId };
}

function extraTarget(value: Seed, slotKey: string): Focus {
  const environmentId = createWorkspaceEnvironment({
    projectId: value.projectId,
    kind: "container",
    environmentId: slotKey,
    now,
  });
  return { projectId: value.projectId, environmentId, ctx: value.ctx };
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
  const deadline = Date.now() + 15_000;
  for (;;) {
    const view = getExecution(
      { projectId: target.projectId, environmentId: target.environmentId, executionId },
      target.ctx,
    );
    if (view.terminalAt !== null) return view;
    if (Date.now() > deadline) throw new Error(`执行 ${executionId} 未在 15s 内结束`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitForRunning(target: Focus, executionId: string) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const view = getExecution(
      { projectId: target.projectId, environmentId: target.environmentId, executionId },
      target.ctx,
    );
    if (view.state === "running") return view;
    if (view.terminalAt !== null) throw new Error(`执行 ${executionId} 提前结束`);
    if (Date.now() > deadline) throw new Error(`执行 ${executionId} 未在 10s 内进入 running`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function resource(environmentId: string) {
  return sqlite
    .prepare(
      "SELECT incarnation,state,provider_ref AS providerRef FROM environment_resource WHERE environment_id=? ORDER BY incarnation DESC LIMIT 1",
    )
    .get(environmentId) as { incarnation: number; state: string; providerRef: string } | undefined;
}

function resourceRef(environmentId: string) {
  const row = resource(environmentId);
  assert.ok(row, "资源必须存在");
  return JSON.parse(row.providerRef) as {
    containerId: string;
    containerName: string;
    volumeName: string;
    incarnation: number;
    uid: number;
    gid: number;
    network: string;
    imageDigest: string;
  };
}

function boundaryKey(environmentId: string): string | undefined {
  const row = sqlite
    .prepare("SELECT boundary_key AS boundaryKey FROM environment_boundary WHERE environment_id=?")
    .get(environmentId) as { boundaryKey: string } | undefined;
  return row?.boundaryKey;
}

function fakeDocker(args: string[], env: Record<string, string> = {}): string {
  return execFileSync(process.env.SPROUT_DOCKER_BIN!, args, {
    encoding: "utf8",
    env: { ...process.env, ...env },
  }).trim();
}

function calls(): string[][] {
  if (!existsSync(join(dockerState, "calls.jsonl"))) return [];
  return readFileSync(join(dockerState, "calls.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { argv: string[] }).argv);
}

function createCall(containerName: string): string[] {
  const call = calls().find((argv) => argv[0] === "container" && argv.includes(containerName));
  assert.ok(call, `未找到 ${containerName} 的 create 调用`);
  return call;
}

type FakeContainer = {
  name: string;
  labels: Record<string, string>;
  user: string;
  network: string;
  running: boolean;
  mounts: Array<{ Type: string; Name: string; Destination: string }>;
};

function fakeContainer(containerId: string): FakeContainer {
  return JSON.parse(
    readFileSync(join(dockerState, "containers", `${containerId}.json`), "utf8"),
  ) as FakeContainer;
}

function codeIs(code: string) {
  return (error: unknown) => (error as { code?: string }).code === code;
}

test("two container targets of one Project run and write in parallel", async () => {
  const value = seed("container-parallel");
  const a = value;
  const b = extraTarget(value, "container-b");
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

  const readA = submit(a, { kind: "file_read", path: "a.txt", maxBytes: 65_536 }, generationA);
  const readB = submit(b, { kind: "file_read", path: "b.txt", maxBytes: 65_536 }, generationB);
  const [fileA, fileB] = await Promise.all([
    waitForTerminal(a, readA.executionId),
    waitForTerminal(b, readB.executionId),
  ]);
  assert.equal(fileA.state, "succeeded");
  assert.equal(fileB.state, "succeeded");
  assert.equal((fileA.result as { content: string }).content, "a");
  assert.equal((fileB.result as { content: string }).content, "b");

  const refA = resourceRef(a.environmentId);
  const refB = resourceRef(b.environmentId);
  assert.notEqual(refA.containerId, refB.containerId);
  assert.notEqual(refA.volumeName, refB.volumeName);
  assert.equal(refA.incarnation, 1);
  assert.equal(refB.incarnation, 1);
  assert.equal(containerHealth(a.projectId, a.environmentId).state, "ready");
  assert.equal(containerHealth(b.projectId, b.environmentId).state, "ready");

  release(a, generationA);
  release(b, generationB);
});

test("container create uses labels, pinned image, non-root and no host surface", () => {
  const value = seed("container-flags");
  const generation = acquire(value, 0);
  const ref = resourceRef(value.environmentId);
  const call = createCall(ref.containerName);

  assert.ok(call.includes("--read-only"));
  assert.ok(call.includes("--network"));
  assert.equal(call[call.indexOf("--network") + 1], "bridge");
  assert.equal(ref.network, "egress");
  assert.ok(call.includes("--cap-drop"));
  assert.equal(call[call.indexOf("--cap-drop") + 1], "ALL");
  assert.ok(call.includes("--security-opt"));
  assert.equal(call[call.indexOf("--security-opt") + 1], "no-new-privileges");
  assert.equal(call[call.indexOf("--user") + 1], "1000:1000");
  assert.ok(call[call.indexOf("--pids-limit") + 1] === "64");
  assert.ok(call.includes("--mount"));
  assert.equal(
    call[call.indexOf("--mount") + 1],
    `type=volume,source=${ref.volumeName},target=/workspace`,
  );
  assert.equal(call.includes("--privileged"), false);
  assert.equal(call.includes("-v"), false);
  assert.equal(
    call.some((entry) => entry.includes("/var/run/docker.sock")),
    false,
  );

  const lifecycle = calls();
  const createIndex = lifecycle.findIndex(
    (argv) => argv[0] === "container" && argv.includes(ref.containerName),
  );
  const ownershipIndex = lifecycle.findIndex(
    (argv) =>
      argv[0] === "run" && argv.includes(`type=volume,source=${ref.volumeName},target=/workspace`),
  );
  const startIndex = lifecycle.findIndex(
    (argv) => argv[0] === "start" && argv[1] === ref.containerId,
  );
  assert.ok(createIndex >= 0 && ownershipIndex > createIndex && startIndex > ownershipIndex);
  const volumeMeta = JSON.parse(
    readFileSync(join(dockerState, "volumes", `${ref.volumeName}.json`), "utf8"),
  ) as { Owner?: string };
  assert.equal(volumeMeta.Owner, "1000:1000");

  const container = fakeContainer(ref.containerId);
  assert.equal(container.labels["sprout.managed"], "true");
  assert.equal(container.labels["sprout.provider"], "container");
  assert.equal(container.labels["sprout.project.id"], value.projectId);
  assert.equal(container.labels["sprout.environment.id"], value.environmentId);
  assert.equal(container.labels["sprout.environment.incarnation"], "1");
  assert.equal(container.labels["sprout.image.digest"], `sha256:${DIGEST}`);
  assert.equal(container.user, "1000:1000");
  assert.equal(container.network, "bridge");
  assert.equal(container.mounts[0]?.Destination, "/workspace");
  assert.equal(boundaryKey(value.environmentId), `container:${ref.containerId}`);
  assert.equal(
    JSON.parse(resource(value.environmentId)!.providerRef).imageDigest,
    `sha256:${DIGEST}`,
  );

  release(value, generation);
});

test("Project 配置保存容器镜像并在局部更新时保留", () => {
  const projectId = newId(ID_PREFIXES.project);
  sqlite
    .prepare("INSERT INTO project(id,name,created_by) VALUES (?,?,'owner')")
    .run(projectId, "container-profile-image");
  const ctx = { userId: "owner", requestId: newId(ID_PREFIXES.request) };
  const image = `${IMAGE}@sha256:${"c".repeat(64)}`;
  updateProjectProfile(projectId, { environmentKind: "container", containerImage: image }, ctx);
  assert.equal(getProjectProfile(projectId, ctx).containerImage, image);
  updateProjectProfile(projectId, { defaultBranch: "release" }, ctx);
  assert.equal(getProjectProfile(projectId, ctx).containerImage, image);
  updateProjectProfile(projectId, { containerImage: null }, ctx);
  assert.equal(getProjectProfile(projectId, ctx).containerImage, undefined);
});

test("Project 容器镜像覆盖服务器默认镜像", () => {
  const value = seed("container-project-image");
  const image = `${IMAGE}@sha256:${"b".repeat(64)}`;
  sqlite
    .prepare("UPDATE project_profile SET environment_settings_json=? WHERE project_id=?")
    .run(JSON.stringify({ kind: "container", image }), value.projectId);
  acquire(value, 0);
  assert.equal(JSON.parse(resource(value.environmentId)!.providerRef).image, image);
  release(value, 1);
});

test("tag-only and mismatched images fail closed", () => {
  const tagValue = seed("container-tag");
  const previous = process.env.SPROUT_CONTAINER_IMAGE;
  try {
    process.env.SPROUT_CONTAINER_IMAGE = "alpine:3";
    assert.throws(() => acquire(tagValue, 0), codeIs("conflict"));
  } finally {
    process.env.SPROUT_CONTAINER_IMAGE = previous;
  }
  assert.equal(resource(tagValue.environmentId), undefined);
  assert.equal(
    getLease({ projectId: tagValue.projectId, environmentId: tagValue.environmentId }, tagValue.ctx)
      .lease.state,
    "free",
  );

  const mismatchValue = seed("container-mismatch");
  try {
    process.env.SPROUT_FAKE_DOCKER_IMAGE_MISMATCH = "1";
    assert.throws(() => acquire(mismatchValue, 0), codeIs("conflict"));
  } finally {
    delete process.env.SPROUT_FAKE_DOCKER_IMAGE_MISMATCH;
  }
  assert.equal(resource(mismatchValue.environmentId), undefined);
  assert.equal(
    getLease(
      { projectId: mismatchValue.projectId, environmentId: mismatchValue.environmentId },
      mismatchValue.ctx,
    ).lease.state,
    "free",
  );
});

test("a missing container is fenced, then the next acquire creates incarnation 2", async () => {
  const value = seed("container-missing");
  const first = acquire(value, 0);
  const ref = resourceRef(value.environmentId);
  fakeDocker(["rm", "-f", ref.containerId]);

  assert.equal(containerHealth(value.projectId, value.environmentId).state, "missing");
  assert.throws(
    () =>
      submit(value, { kind: "file_write", path: "a.txt", content: "x", mode: "overwrite" }, first),
    codeIs("directory_unavailable"),
  );

  const freed = release(value, first);
  assert.equal(resource(value.environmentId)!.state, "lost");

  const second = acquire(value, freed);
  assert.equal(second, freed + 1);
  const nextRef = resourceRef(value.environmentId);
  assert.equal(resource(value.environmentId)!.incarnation, 2);
  assert.notEqual(nextRef.containerId, ref.containerId);
  assert.throws(
    () => submit(value, { kind: "file_read", path: "a.txt", maxBytes: 65_536 }, first),
    codeIs("lease_stale_generation"),
  );

  const read = submit(
    value,
    { kind: "file_write", path: "fresh.txt", content: "ok", mode: "overwrite" },
    second,
  );
  assert.equal((await waitForTerminal(value, read.executionId)).state, "succeeded");
  release(value, second);
});

test("release stops and retains the container for the next acquire", () => {
  const value = seed("container-retain");
  const first = acquire(value, 0);
  const ref = resourceRef(value.environmentId);
  const freed = release(value, first);
  assert.equal(resource(value.environmentId)!.state, "retained");
  assert.equal(fakeContainer(ref.containerId).running, false);
  assert.equal(existsSync(join(dockerState, "volumes", `${ref.volumeName}.json`)), true);

  const second = acquire(value, freed);
  assert.equal(resource(value.environmentId)!.incarnation, 1);
  assert.equal(resourceRef(value.environmentId).containerId, ref.containerId);
  assert.equal(fakeContainer(ref.containerId).running, true);
  release(value, second);
});

test("acquire without environmentId creates a workspace, release retains it, a later acquire reopens it by handle", () => {
  const { projectId, ctx } = seedProject("container-new-workspace");
  const created = acquireLease(
    { projectId, action: "acquire", requestId: newId(ID_PREFIXES.request) },
    ctx,
  );
  assert.equal(created.state, "completed");
  const firstId = created.environmentId;
  assert.match(firstId, /^ws_[0-9a-f]+$/);
  const first = created.completedGeneration!;
  const ref = resourceRef(firstId);

  const listed = listWorkspaceLeases({ projectId }, ctx);
  assert.deepEqual(
    listed.workspaces.map((workspace) => ({
      environmentId: workspace.environmentId,
      state: workspace.state,
      resourceState: workspace.resourceState,
    })),
    [{ environmentId: firstId, state: "held", resourceState: "ready" }],
  );

  const freed = releaseLease(
    {
      projectId,
      environmentId: firstId,
      action: "release",
      expectedGeneration: first,
      requestId: newId(ID_PREFIXES.request),
    },
    ctx,
  ).completedGeneration!;
  assert.equal(resource(firstId)!.state, "retained");
  assert.equal(fakeContainer(ref.containerId).running, false);
  assert.deepEqual(
    listWorkspaceLeases({ projectId }, ctx).workspaces.map((workspace) => workspace.state),
    ["free"],
  );

  const reopened = acquireLease(
    {
      projectId,
      environmentId: firstId,
      action: "acquire",
      expectedGeneration: freed,
      requestId: newId(ID_PREFIXES.request),
    },
    ctx,
  );
  assert.equal(reopened.state, "completed");
  assert.equal(reopened.completedGeneration, freed + 1);
  assert.equal(resource(firstId)!.incarnation, 1);
  assert.equal(resourceRef(firstId).containerId, ref.containerId);
  assert.equal(fakeContainer(ref.containerId).running, true);
  releaseLease(
    {
      projectId,
      environmentId: firstId,
      action: "release",
      expectedGeneration: reopened.completedGeneration!,
      requestId: newId(ID_PREFIXES.request),
    },
    ctx,
  );
});

function dockerFileCount(directory: "containers" | "volumes"): number {
  return readdirSync(join(dockerState, directory)).filter((name) => name.endsWith(".json")).length;
}

test("a failed first acquire removes the container and volume it created", () => {
  const value = seed("container-failed-first-acquire");
  const containersBefore = dockerFileCount("containers");
  const volumesBefore = dockerFileCount("volumes");
  sqlite.exec(
    "CREATE TRIGGER fail_acquire_receipt BEFORE INSERT ON lease_mutation WHEN NEW.action='acquire' BEGIN SELECT RAISE(ABORT,'injected acquire receipt failure'); END",
  );
  try {
    assert.throws(() => acquire(value, 0), /injected acquire receipt failure/);
  } finally {
    sqlite.exec("DROP TRIGGER fail_acquire_receipt");
  }
  assert.equal(resource(value.environmentId), undefined);
  assert.equal(dockerFileCount("containers"), containersBefore);
  assert.equal(dockerFileCount("volumes"), volumesBefore);
  assert.equal(
    getLease({ projectId: value.projectId, environmentId: value.environmentId }, value.ctx).lease
      .state,
    "free",
  );
});

test("a nested acquire without a plan cleans up when the outer transaction rolls back", () => {
  const value = seed("container-outer-rollback");
  const containersBefore = dockerFileCount("containers");
  const volumesBefore = dockerFileCount("volumes");
  assert.throws(
    () =>
      sqlite
        .transaction(() => {
          acquire(value, 0);
          throw new Error("outer rollback");
        })
        .immediate(),
    /outer rollback/,
  );
  assert.equal(resource(value.environmentId), undefined);
  assert.equal(dockerFileCount("containers"), containersBefore);
  assert.equal(dockerFileCount("volumes"), volumesBefore);
});

test("a failed reopen stops a container whose start was reported as failed", () => {
  const value = seed("container-start-reported-failure");
  const first = acquire(value, 0);
  const ref = resourceRef(value.environmentId);
  const freed = release(value, first);
  assert.equal(fakeContainer(ref.containerId).running, false);
  try {
    process.env.SPROUT_FAKE_DOCKER_START_REPORT_FAILURE = "1";
    assert.throws(() => acquire(value, freed), codeIs("conflict"));
  } finally {
    delete process.env.SPROUT_FAKE_DOCKER_START_REPORT_FAILURE;
  }
  assert.equal(resource(value.environmentId)!.state, "retained");
  assert.equal(fakeContainer(ref.containerId).running, false);
});

test("a failed replacement acquire preserves the lost incarnation's volume", () => {
  const value = seed("container-failed-replacement");
  const first = acquire(value, 0);
  const ref = resourceRef(value.environmentId);
  fakeDocker(["rm", "-f", ref.containerId]);
  const freed = release(value, first);
  assert.equal(resource(value.environmentId)!.state, "lost");
  assert.equal(existsSync(join(dockerState, "volumes", `${ref.volumeName}.json`)), true);
  const volumesBefore = dockerFileCount("volumes");
  const containersBefore = dockerFileCount("containers");
  sqlite.exec(
    "CREATE TRIGGER fail_replacement_receipt BEFORE INSERT ON lease_mutation WHEN NEW.action='acquire' BEGIN SELECT RAISE(ABORT,'injected replacement failure'); END",
  );
  try {
    assert.throws(() => acquire(value, freed), /injected replacement failure/);
  } finally {
    sqlite.exec("DROP TRIGGER fail_replacement_receipt");
  }
  assert.equal(resource(value.environmentId)!.state, "lost");
  assert.equal(existsSync(join(dockerState, "volumes", `${ref.volumeName}.json`)), true);
  assert.equal(dockerFileCount("volumes"), volumesBefore);
  assert.equal(dockerFileCount("containers"), containersBefore);
});

test("a successful standalone acquire clears its cleanup plan", () => {
  const value = seed("container-plan-reuse");
  const plan = createLeaseCleanupPlan();
  const first = acquireLease(
    {
      projectId: value.projectId,
      environmentId: value.environmentId,
      action: "acquire",
      expectedGeneration: 0,
      requestId: newId(ID_PREFIXES.request),
    },
    value.ctx,
    plan,
  );
  const ref = resourceRef(value.environmentId);
  assert.equal(first.state, "completed");
  assert.equal(plan.pending.length, 0);
  assert.throws(
    () =>
      acquireLease(
        {
          projectId: value.projectId,
          environmentId: value.environmentId,
          action: "acquire",
          expectedGeneration: 99,
          requestId: newId(ID_PREFIXES.request),
        },
        value.ctx,
        plan,
      ),
    codeIs("lease_stale_generation"),
  );
  assert.equal(fakeContainer(ref.containerId).running, true);
  assert.equal(resource(value.environmentId)!.state, "ready");
  release(value, first.completedGeneration!);
});

test("a nested acquire without a plan removes its own artifacts when it fails", () => {
  const value = seed("container-nested-failure");
  const containersBefore = dockerFileCount("containers");
  const volumesBefore = dockerFileCount("volumes");
  sqlite.exec(
    "CREATE TRIGGER fail_nested_receipt BEFORE INSERT ON lease_mutation WHEN NEW.action='acquire' BEGIN SELECT RAISE(ABORT,'injected nested failure'); END",
  );
  try {
    assert.throws(
      () =>
        sqlite
          .transaction(() => {
            acquire(value, 0);
          })
          .immediate(),
      /injected nested failure/,
    );
  } finally {
    sqlite.exec("DROP TRIGGER fail_nested_receipt");
  }
  assert.equal(resource(value.environmentId), undefined);
  assert.equal(dockerFileCount("containers"), containersBefore);
  assert.equal(dockerFileCount("volumes"), volumesBefore);
});

test("a failed reopen leaves the retained container stopped, not running", () => {
  const value = seed("container-failed-reopen");
  const first = acquire(value, 0);
  const ref = resourceRef(value.environmentId);
  const freed = release(value, first);
  assert.equal(fakeContainer(ref.containerId).running, false);
  sqlite.exec(
    "CREATE TRIGGER fail_reopen_receipt BEFORE INSERT ON lease_mutation WHEN NEW.action='acquire' BEGIN SELECT RAISE(ABORT,'injected reopen receipt failure'); END",
  );
  try {
    assert.throws(() => acquire(value, freed), /injected reopen receipt failure/);
  } finally {
    sqlite.exec("DROP TRIGGER fail_reopen_receipt");
  }
  assert.equal(resource(value.environmentId)!.state, "retained");
  assert.equal(fakeContainer(ref.containerId).running, false);
  assert.equal(existsSync(join(dockerState, "volumes", `${ref.volumeName}.json`)), true);
});

test("explicit destroy removes the volume left by a lost container", () => {
  const value = seed("container-lost-volume");
  const generation = acquire(value, 0);
  const ref = resourceRef(value.environmentId);
  fakeDocker(["rm", "-f", ref.containerId]);
  release(value, generation);
  assert.equal(resource(value.environmentId)!.state, "lost");
  assert.equal(existsSync(join(dockerState, "volumes", `${ref.volumeName}.json`)), true);

  destroyContainerTarget({ projectId: value.projectId, environmentId: value.environmentId }, now);
  assert.equal(resource(value.environmentId)!.state, "destroyed");
  assert.equal(existsSync(join(dockerState, "volumes", `${ref.volumeName}.json`)), false);
});

test("a new hold beyond maxLeases returns lease_limit and leaves no workspace behind", () => {
  const { projectId, ctx } = seedProject("container-limit");
  sqlite
    .prepare("UPDATE project_profile SET environment_settings_json=? WHERE project_id=?")
    .run(JSON.stringify({ kind: "container", maxLeases: 1, container: {} }), projectId);
  const first = acquireLease(
    { projectId, action: "acquire", requestId: newId(ID_PREFIXES.request) },
    ctx,
  );
  assert.equal(first.state, "completed");
  assert.throws(
    () =>
      acquireLease({ projectId, action: "acquire", requestId: newId(ID_PREFIXES.request) }, ctx),
    (error: unknown) => (error as { code?: string }).code === "lease_limit",
  );
  assert.equal(listWorkspaceLeases({ projectId }, ctx).workspaces.length, 1);
  releaseLease(
    {
      projectId,
      environmentId: first.environmentId,
      action: "release",
      expectedGeneration: first.completedGeneration!,
      requestId: newId(ID_PREFIXES.request),
    },
    ctx,
  );
});

test("explicit destroy removes the container and its exclusive volume", () => {
  const value = seed("container-destroy");
  const first = acquire(value, 0);
  const ref = resourceRef(value.environmentId);
  const freed = release(value, first);
  destroyContainerTarget({ projectId: value.projectId, environmentId: value.environmentId }, now);

  assert.equal(resource(value.environmentId)!.state, "destroyed");
  assert.equal(existsSync(join(dockerState, "containers", `${ref.containerId}.json`)), false);
  assert.equal(existsSync(join(dockerState, "volumes", `${ref.volumeName}.json`)), false);
  assert.equal(boundaryKey(value.environmentId), undefined);

  const second = acquire(value, freed);
  assert.equal(resource(value.environmentId)!.incarnation, 2);
  assert.notEqual(resourceRef(value.environmentId).containerId, ref.containerId);
  release(value, second);
});

test("explicit destroy drains an admitted shell before removing the container", async () => {
  const value = seed("container-drain");
  const generation = acquire(value, 0);
  const running = submit(
    value,
    { kind: "shell", command: "exec sleep 30", waitMs: 5000 },
    generation,
  );
  await waitForRunning(value, running.executionId);

  const freed = release(value, generation);
  const drained = sqlite
    .prepare("SELECT state,failure_reason AS failureReason FROM local_execution WHERE id=?")
    .get(running.executionId) as { state: string; failureReason: string | null };
  assert.equal(drained.state, "failed");
  assert.equal(drained.failureReason, "cancelled");
  destroyContainerTarget({ projectId: value.projectId, environmentId: value.environmentId }, now);
  assert.equal(resource(value.environmentId)!.state, "destroyed");

  const again = acquire(value, freed);
  assert.equal(resource(value.environmentId)!.incarnation, 2);
  release(value, again);
});

test("the runtime being unavailable rejects acquire without a host fallback", () => {
  const value = seed("container-down");
  try {
    process.env.SPROUT_FAKE_DOCKER_DOWN = "1";
    assert.throws(() => acquire(value, 0), codeIs("machine_unavailable"));
  } finally {
    delete process.env.SPROUT_FAKE_DOCKER_DOWN;
  }
  assert.equal(resource(value.environmentId), undefined);
  assert.equal(
    getLease({ projectId: value.projectId, environmentId: value.environmentId }, value.ctx).lease
      .state,
    "free",
  );
});

test("root-relative paths reject traversal and absolute input", async () => {
  const value = seed("container-paths");
  const generation = acquire(value, 0);
  for (const path of ["../escape", "a/../../escape", "/etc/passwd"]) {
    assert.throws(
      () =>
        submit(value, { kind: "file_write", path, content: "x", mode: "overwrite" }, generation),
      codeIs("directory_unavailable"),
    );
  }
  assert.throws(
    () =>
      submit(value, { kind: "shell", command: "pwd", cwd: "../escape", waitMs: 5000 }, generation),
    codeIs("directory_unavailable"),
  );
  const write = submit(
    value,
    { kind: "file_write", path: "nested/ok.txt", content: "ok", mode: "overwrite" },
    generation,
  );
  assert.equal((await waitForTerminal(value, write.executionId)).state, "succeeded");
  const read = submit(
    value,
    { kind: "file_read", path: "nested/ok.txt", maxBytes: 65_536 },
    generation,
  );
  const view = await waitForTerminal(value, read.executionId);
  assert.equal((view.result as { content: string }).content, "ok");
  release(value, generation);
});

test("process list reports container pids and never the host", () => {
  const value = seed("container-processes");
  const generation = acquire(value, 0);
  const listed = containerProcessList(resourceRef(value.environmentId).containerId, 200);
  assert.equal(listed.items[0]?.pid, 1);
  assert.equal(listed.items[0]?.command, "sprout-entrypoint");
  assert.equal(
    listed.items.some((item) => item.pid === process.pid),
    false,
  );
  release(value, generation);
});
