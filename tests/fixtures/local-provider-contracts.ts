/**
 * 本机 provider 的重放契约：建 Project 工作区 root / 认领 boundary / 走 remote operation
 * 契约执行 / 释放。脚本自带临时 DATABASE_URL、SPROUT_ENVIRONMENT_ROOT 与
 * SPROUT_REPO_DIR，输出只有固定 PASS 行。
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= join(
  process.env.TMPDIR ?? "/tmp",
  `sprout-local-contracts-${process.pid}.sqlite`,
);
process.env.SPROUT_REPO_DIR ??= join(
  process.env.TMPDIR ?? "/tmp",
  `sprout-local-contracts-${process.pid}`,
);

const { ID_PREFIXES, newId } = await import("../../src/contracts/ids");
const { sqlite } = await import("../../src/db");
const { migrateDatabase } = await import("../../src/db/migrate");
const { hashCredential } = await import("../../src/domain/machine");
const { localEnvironmentId } = await import("../../src/domain/environment");
const { acquireLease, releaseLease } = await import("../../src/server/lease");
const { environmentHealth } = await import("../../src/server/local-runtime");
const { containmentStatus } = await import("../../src/server/local-sandbox");
const { getExecution, requestExecution } = await import("../../src/server/remote");
type AgentRemoteContext = import("../../src/server/lease").AgentRemoteContext;

migrateDatabase();
const bootId = newId(ID_PREFIXES.boot);
const now = new Date();
sqlite
  .prepare(
    "INSERT OR IGNORE INTO runtime_boot(id,started_at,phase,pid,app_version) VALUES (?,1,'ready',1,'test')",
  )
  .run(bootId);
const userId = `usr_${randomBytes(4).toString("hex")}`;
sqlite
  .prepare(
    "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
  )
  .run(userId, "local-contract", `${userId}@example.test`);
const projectId = newId(ID_PREFIXES.project);
sqlite
  .prepare("INSERT INTO project(id,name,created_by) VALUES (?,?,?)")
  .run(projectId, "Local contract", userId);
sqlite
  .prepare(
    "INSERT INTO project_profile(project_id,environment_kind,environment_settings_json,environment_revision,updated_at) VALUES (?,'localmachine','{}',1,1)",
  )
  .run(projectId);
const chatId = newId(ID_PREFIXES.chat);
sqlite
  .prepare(
    "INSERT INTO chat(id,project_id,kind,owner_kind,owner_id,created_by) VALUES (?,?,'crew','human',?,?)",
  )
  .run(chatId, projectId, userId, userId);

const profileId = newId(ID_PREFIXES.agentProfile);
const instanceId = newId(ID_PREFIXES.instance);
const runId = newId(ID_PREFIXES.run);
sqlite
  .prepare("INSERT INTO agent_profile(id,name,created_by) VALUES (?,?,?)")
  .run(profileId, "Local contract", userId);
sqlite
  .prepare("INSERT INTO project_member(project_id,agent_profile_id,added_by) VALUES (?,?,?)")
  .run(projectId, profileId, userId);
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
    userId,
    projectId,
    chatId,
    instanceId,
    runId,
    now.getTime(),
    now.getTime() + 3_600_000,
  );

const ctx: AgentRemoteContext = {
  userId,
  projectId,
  chatId,
  instanceId,
  runId,
  grantId,
  bootId,
  now,
  requestId: newId(ID_PREFIXES.request),
};
const environmentId = localEnvironmentId(projectId);
const key = { projectId, environmentId };

function mutate(action: "acquire" | "release", expectedGeneration: number): number {
  const request = {
    ...key,
    expectedGeneration,
    requestId: newId(ID_PREFIXES.request),
  };
  const mutation =
    action === "acquire"
      ? acquireLease({ ...request, action }, ctx)
      : releaseLease({ ...request, action }, ctx);
  assert.equal(mutation.state, "completed", `${action} 必须完成`);
  return mutation.completedGeneration!;
}

function submit(
  operation: Parameters<typeof requestExecution>[0]["operation"],
  generation: number,
) {
  return requestExecution(
    {
      ...key,
      requestId: newId(ID_PREFIXES.request),
      authorizationGeneration: generation,
      operation,
    },
    ctx,
  );
}

async function terminal(executionId: string) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const view = getExecution({ ...key, executionId }, ctx);
    if (view.terminalAt !== null) return view;
    if (Date.now() > deadline) throw new Error(`执行 ${executionId} 未在 10s 内结束`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

if (!containmentStatus().available) {
  console.log("SKIP localmachine provider contracts: containment unavailable");
  process.exit(77);
}

const generation = mutate("acquire", 0);
const root = join(process.env.SPROUT_REPO_DIR!, ".workspaces", projectId);
assert.ok(existsSync(root), "acquire 必须建出 Project 工作区 root");
const boundary = sqlite
  .prepare("SELECT boundary_key AS boundaryKey FROM environment_boundary WHERE environment_id=?")
  .get(environmentId) as { boundaryKey: string };
assert.equal(boundary.boundaryKey.length > 0, true);
assert.equal(environmentHealth(projectId, environmentId).state, "ready");

const shell = submit({ kind: "shell", command: "printf 'local-ok'", waitMs: 5000 }, generation);
assert.equal((await terminal(shell.executionId)).state, "succeeded");
const written = submit(
  { kind: "file_write", path: "contract/note.txt", content: "ok", mode: "overwrite" },
  generation,
);
assert.equal((await terminal(written.executionId)).state, "succeeded");
const read = submit({ kind: "file_read", path: "contract/note.txt", maxBytes: 1024 }, generation);
assert.equal(
  ((await terminal(read.executionId)).result as { content?: string } | undefined)?.content,
  "ok",
);
assert.throws(
  () => submit({ kind: "file_read", path: "../escape", maxBytes: 64 }, generation),
  (error: unknown) => (error as { code?: string }).code === "directory_unavailable",
  "路径逃逸必须 fail closed",
);

const freed = mutate("release", generation);
assert.equal(freed, generation + 1);
assert.ok(existsSync(root), "默认 retain 保留 managed root");
assert.equal(environmentHealth(projectId, environmentId).state, "ready");

console.log("PASS localmachine provider provisions managed root and claims boundary");
console.log("PASS localmachine provider executes shell/file through the remote contract");
console.log("PASS localmachine provider rejects escaping paths and releases to retain");
