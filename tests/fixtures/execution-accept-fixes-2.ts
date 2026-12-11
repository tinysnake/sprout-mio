// 真实 SQLite + 真实 OS 子进程 + 真实 Worker 侧登记表：第二轮独立验收 R1/R2 的修复与反证。
// R1 走真实领域边界（enqueueCancellation / cancelExecution）；R2 走真实协议往返：
// RemoteDispatcher 的 outbox、runner 的 claim/result 都是真实文件，命令是真实子进程。
// 私有库、runner token、state-dir 与命令正文都留在 mktemp，不进日志。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isIncompleteLogState } from "../../src/components/machine/presentation";
import { ID_PREFIXES, newId } from "../../src/contracts/ids";
import type { ExecutionCancellationView } from "../../src/contracts/remote";
import type { MachineContext } from "../../src/domain/machine";
import { createMachine, saveProjectMachineBinding } from "../../src/domain/machine";
import { sqlite } from "../../src/db";
import { migrateDatabase } from "../../src/db/migrate";
import type { AgentRemoteContext } from "../../src/server/lease";
import { acquireLease, releaseLease } from "../../src/server/lease";
import {
  cancelExecution,
  enqueueCancellation,
  getExecution,
  readExecutionLog,
  requestExecution,
} from "../../src/server/remote";
import { enrollWorker, exchangeWorker, openWorker } from "../../src/server/worker-gateway";
import { ExecutionRegistry, ExecutionStore } from "../../src/worker/executions";
import { RemoteDispatcher } from "../../src/worker/remote";
import { seedRemoteActor } from "./remote-actors";
import { remoteEnvironmentId } from "../../src/contracts/environment";

migrateDatabase();
const checks: string[] = [];
const pass = (name: string) => {
  checks.push(name);
  console.log(`PASS ${name}`);
};
const bootId = newId(ID_PREFIXES.boot);
sqlite
  .prepare(
    "INSERT INTO runtime_boot(id,started_at,phase,pid,app_version) VALUES (?,1,'ready',1,'test')",
  )
  .run(bootId);
for (const user of ["owner", "stranger"])
  sqlite
    .prepare(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
    )
    .run(user, user, `${user}@example.test`);
const projectId = newId(ID_PREFIXES.project);
sqlite
  .prepare("INSERT INTO project(id,name,created_by) VALUES (?,'Accept2','owner')")
  .run(projectId);

const firstHolder = seedRemoteActor(sqlite, "owner", projectId, bootId);
const nextHolder = seedRemoteActor(sqlite, "owner", projectId, bootId);
const human: MachineContext = {
  userId: "owner",
  bootId,
  now: new Date(),
  requestId: newId(ID_PREFIXES.request),
};
const machine = createMachine({ name: "Accept2 Mac" }, firstHolder);
const machineId = machine.detail.machine.id;
saveProjectMachineBinding(
  { projectId, machineId, description: "fixture", expectedRevision: null },
  firstHolder,
);
const key = { projectId, environmentId: remoteEnvironmentId(projectId, machineId) };
const req = () => newId(ID_PREFIXES.request);
const fail = (code: string) => (error: unknown) =>
  error instanceof Error && "code" in error && error.code === code;
const rowCount = () =>
  (sqlite.prepare("SELECT COUNT(*) AS n FROM execution_cancellation").get() as { n: number }).n;
const diagnosticCount = () =>
  (sqlite.prepare("SELECT COUNT(*) AS n FROM diagnostic_event").get() as { n: number }).n;
const suspend = (ms: number) => new Promise((done) => setTimeout(done, ms));
/** 只看内核还认不认这个 pid：命令组没有任何残留才叫收尸完毕。 */

acquireLease({ ...key, action: "acquire", requestId: req(), expectedGeneration: 0 }, firstHolder);
const secret = "b".repeat(43);
const wire = { machineId, secret, version: 3 as const, requestId: req() };
enrollWorker({ ...wire, ticket: machine.ticket }, firstHolder);
const stateDirectory = mkdtempSync(join(tmpdir(), "p4c-accept2-state-"));
let session = openWorker({ ...wire, attemptId: randomUUID() }, firstHolder).session;
const dispatchSession = session;
let seq = 0;
type Exchange = ReturnType<typeof exchangeWorker>;
const capability = {
  platform: "darwin" as const,
  arch: "arm64" as const,
  workerVersion: "test",
  shells: [
    {
      path: "/bin/sh",
      kind: "sh" as const,
      version: null,
      checkedAt: firstHolder.now.toISOString(),
      probe: { kind: "success" as const },
    },
  ],
  remoteOperations: ["shell" as const],
};
const exchange = (remote: Record<string, unknown> = {}) => {
  const used = ++seq;
  const response: Exchange = exchangeWorker(
    {
      version: 3,
      requestId: wire.requestId,
      secret,
      session,
      seq: used,
      mode: "normal",
      capability,
      observations: [],
      remote: { results: [], fenceAcks: [], mcp: [], mcpCursors: [], ...remote } as never,
    },
    { ...firstHolder, now: new Date() },
  );
  return { used, response };
};
exchange();
/** durable 退出证据在终态 ACK 之前快照：ACK 之后 outbox（含 result.json）就该被清掉。 */
const watched = new Set<string>();
function round(worker: RemoteDispatcher) {
  const outgoing = worker.outgoing(1048576);
  const { used, response } = exchange(outgoing as never);
  worker.accept(response, used, []);
  return response;
}
function makeDispatcher() {
  return new RemoteDispatcher(
    session,
    capability as never,
    Date.now,
    undefined as never,
    new ExecutionRegistry(new ExecutionStore(stateDirectory), Date.now),
  );
}
async function burstExited(executionId: string) {
  const deadline = Date.now() + 5000;
  const result = join(stateDirectory, "executions", executionId, "result.json");
  while (!existsSync(result) && Date.now() < deadline) await suspend(1);
  assert.ok(existsSync(result), "真实大输出命令必须先退出，再开始补送终态及积压帧");
}
const shell = (command: string, waitMs = 1000) => ({
  kind: "shell" as const,
  command,
  cwd: "/tmp",
  waitMs,
});
const submit = (ctx: AgentRemoteContext, generation: number, command: string, waitMs = 1000) => {
  const submitted = requestExecution(
    {
      ...key,
      requestId: req(),
      authorizationGeneration: generation,
      operation: shell(command, waitMs),
    },
    ctx,
  );
  watched.add(submitted.executionId);
  return submitted;
};
const view = (executionId: string, ctx: AgentRemoteContext | MachineContext = firstHolder) =>
  getExecution({ ...key, executionId }, ctx);
const executionFiles = (executionId: string) => {
  const directory = join(stateDirectory, "executions", executionId);
  return existsSync(directory) ? readdirSync(directory) : [];
};
/** 取消事实可能被 holder 之外的读取挡住，直接在真实表上读同一条行。 */
function cancellationOf(executionId: string): ExecutionCancellationView | null {
  const row = sqlite
    .prepare("SELECT * FROM execution_cancellation WHERE execution_id = ?")
    .get(executionId) as Record<string, unknown> | undefined;
  if (!row) return null;
  const stamp = (value: unknown) => (value === null ? null : new Date(Number(value)).toISOString());
  return {
    projectId: row.project_id as string,
    environmentId: row.environment_id as string,
    cancelId: row.id as ExecutionCancellationView["cancelId"],
    executionId: row.execution_id as ExecutionCancellationView["executionId"],
    state: row.state as ExecutionCancellationView["state"],
    requestedAt: stamp(row.requested_at)!,
    deliveredAt: stamp(row.delivered_at),
    exitedAt: stamp(row.exited_at),
    signalOutcome: row.signal_outcome as ExecutionCancellationView["signalOutcome"],
    failureReason: row.failure_reason as ExecutionCancellationView["failureReason"],
  };
}
/** 终态报告的身份来自真实执行行；投递会话就是当初下发它的那一代。 */
function reportIdentity(executionId: string) {
  const row = sqlite.prepare("SELECT * FROM remote_execution WHERE id = ?").get(executionId) as {
    project_id: string;
    environment_id: string;
    machine_id: string;
    authorization_generation: number;
    holder_instance_id: string;
    dispatch_seq: number;
    payload_hash: string;
  };
  return {
    executionId,
    projectId: row.project_id,
    environmentId: row.environment_id,
    machineId: row.machine_id,
    authorizationGeneration: row.authorization_generation,
    holderInstanceId: row.holder_instance_id,
    fingerprint: row.payload_hash,
    dispatchSeq: row.dispatch_seq,
    dispatchSession,
  };
}

// ── R1：取消幂等重放不得跳过代次与租约核对 ────────────────────────────────────
const cancellable = submit(firstHolder, 1, "true");
exchange();
const cancelInput = {
  ...key,
  executionId: cancellable.executionId,
  requestId: req(),
  policy: "term_then_kill" as const,
  termWaitMs: 2000,
  authorizationGeneration: 1,
};
const first = enqueueCancellation(cancelInput, firstHolder);
assert.equal(first.state, "requested");
pass("R1 正证：当前代次的取消入队为 requested");

const replay = enqueueCancellation(cancelInput, firstHolder);
assert.equal(replay.cancelId, first.cancelId);
assert.equal(replay.state, first.state);
pass("R1 正证：同代次重放返回同一 cancelId 与原状态，不新增行");

const beforeDiagnostics = diagnosticCount();
for (const generation of [2, 4])
  assert.throws(
    () => enqueueCancellation({ ...cancelInput, authorizationGeneration: generation }, firstHolder),
    fail("lease_stale_generation"),
  );
assert.equal(rowCount(), 1);
assert.equal(diagnosticCount(), beforeDiagnostics);
pass("R1 反证：幂等重放声明错代次（2 与 4）都是 lease_stale_generation，不写行、不写诊断");

// 执行到终态：终态报告先把它 drain 掉（真实租约动作要求没有未 drain 的下发）。
exchange({
  results: [
    {
      ...reportIdentity(cancellable.executionId),
      phase: "terminal",
      drained: true,
      outcome: "succeeded",
      payload: {
        kind: "shell",
        pid: 4812,
        exited: true,
        exitCode: 0,
        stdout: "",
        stderr: "",
        truncated: false,
      },
    },
  ],
});
assert.notEqual(view(cancellable.executionId).terminalAt, null);
assert.equal(cancellationOf(cancellable.executionId)!.state, "already_exited");
// 已终态的执行：同一代次的新 requestId 报已终态，而原 requestId 的幂等重放仍返回原取消事实。
assert.throws(
  () => enqueueCancellation({ ...cancelInput, requestId: req() }, firstHolder),
  fail("cancellation_already_terminal"),
);
assert.equal(enqueueCancellation(cancelInput, firstHolder).cancelId, first.cancelId);
pass(
  "R1 正证：执行已终态时，原 requestId 的同代次重放仍是同一取消事实，新 requestId 才是 already_terminal",
);

// 同一 requestId 换个分身重放：没有幂等命中，通道核对说它不是 holder。
const rowsBeforeSibling = rowCount();
assert.throws(() => enqueueCancellation(cancelInput, nextHolder), fail("lease_not_holder"));
assert.equal(rowCount(), rowsBeforeSibling);
pass("R1 反证：另一个分身拿同一 requestId 重放被拒（不是 holder），不新增取消行");

// 释放到下一代次、由另一个分身接手后，原代次与原 requestId 的重放必须被拒。
const beforeRows = rowCount();
releaseLease({ ...key, action: "release", requestId: req(), expectedGeneration: 1 }, firstHolder);
acquireLease({ ...key, action: "acquire", requestId: req(), expectedGeneration: 2 }, nextHolder);
assert.throws(() => enqueueCancellation(cancelInput, firstHolder), fail("lease_stale_generation"));
assert.throws(
  () => enqueueCancellation({ ...cancelInput, requestId: req() }, firstHolder),
  fail("lease_stale_generation"),
);
assert.equal(rowCount(), beforeRows);
pass("R1 反证：租约换代次换 holder 后，原代次的重放与新建都被拒且不写取消行");

// 人类路径按当前授权管理旧执行；该执行已有终态，必须拒绝新增取消。
assert.throws(
  () =>
    cancelExecution(
      { executionId: cancellable.executionId, requestId: req() },
      { ...human, now: new Date() },
    ),
  fail("cancellation_already_terminal"),
);
assert.equal(rowCount(), beforeRows);
pass("R1 反证：当前代次的 Human 取消已终态旧执行返回 already_terminal，不写新行");

assert.throws(
  () =>
    cancelExecution(
      { executionId: cancellable.executionId, requestId: req() },
      { ...human, userId: "stranger", now: new Date() },
    ),
  fail("not_found"),
);
pass("R1 反证：另一用户取消同一执行是 not_found");

// ── R2：快速大输出不得丢尾部却声称完整 ────────────────────────────────────────
// 释放 + 重新 acquire 之后租约在代次 3，由 nextHolder 持有。
const generation = 3;
const burst = submit(nextHolder, generation, "head -c 1800000 /dev/zero | tr '\\0' 'x'", 1000);
const worker = makeDispatcher();
round(worker);
await burstExited(burst.executionId);
let producedAtSettle = -1;
let ackedAtSettle = -1;
let settledRound = -1;
for (let index = 0; index < 400; index++) {
  round(worker);
  const current = view(burst.executionId, nextHolder);
  if (worker.registry.runs.get(burst.executionId)?.settled === true && producedAtSettle < 0) {
    producedAtSettle = current.producedThroughSequence ?? 0;
    ackedAtSettle = current.acknowledgedThroughSequence ?? 0;
    settledRound = index;
  }
  if (!executionFiles(burst.executionId).includes("claim.json")) break;
  await suspend(1);
}
const burstView = view(burst.executionId, nextHolder);
// 被裁剪之后，不带游标的读取从可读起点开始，并如实说是裁剪，不冒充完整历史。
assert.ok((burstView.availableFromSequence ?? 1) > 1, "1.8 MB 输出必须触发前缀裁剪");
const burstFirstPage = readExecutionLog(
  { ...key, executionId: burst.executionId, cursor: null, limitBytes: 65536 },
  nextHolder,
);
assert.equal(burstFirstPage.availableFromSequence, burstView.availableFromSequence);
assert.equal(burstFirstPage.logState, "truncated");
assert.ok(
  burstFirstPage.frames.every((frame) => frame.sequence >= burstView.availableFromSequence!),
  "不带游标时不得从被裁掉的前缀开始",
);
// 显式早于可读起点的游标仍要报 gap，不静默从新起点续读。
assert.throws(
  () =>
    readExecutionLog(
      {
        ...key,
        executionId: burst.executionId,
        cursor: {
          executionId: burst.executionId,
          nextSequence: burstView.availableFromSequence! - 2,
        },
        limitBytes: 65536,
      },
      nextHolder,
    ),
  fail("execution_log_gap"),
);
const burstLog = readExecutionLog(
  {
    ...key,
    executionId: burst.executionId,
    cursor: {
      executionId: burst.executionId,
      nextSequence: (burstView.availableFromSequence ?? 1) - 1,
    },
    limitBytes: 65536,
  },
  nextHolder,
);
assert.notEqual(burstView.terminalAt, null, "1.8 MB 输出必须收敛到终态");
assert.equal(burstView.state, "succeeded");
assert.ok(settledRound >= 0, "终态必须在补送过程中被 ACK");
assert.ok(producedAtSettle > 8, `终态 ACK 时宿主只收到 ${producedAtSettle} 帧，仍有帧没送出去`);
assert.ok(
  ackedAtSettle < producedAtSettle,
  `终态 ACK 时已确认前缀 ${ackedAtSettle} 必须小于 Worker 声明的产出位点 ${producedAtSettle}：` +
    "宿主不能把已收到的前缀当成全部产出",
);
assert.equal(burstView.logState === "full", false, "补送完成前不得出现 logState=full");
assert.equal(
  burstLog.acknowledgedThroughSequence,
  burstLog.producedThroughSequence,
  "补送完成后已确认前缀必须覆盖全部已产出帧",
);
assert.equal(burstLog.logState, "truncated");
assert.ok(isIncompleteLogState(burstLog.logState), "丢掉字节的路径不得出现 logState=full");
assert.ok((burstLog.availableFromSequence ?? 1) > 1, "裁剪必须推进可用起点");
assert.deepEqual(burstLog.gapRanges, [], "前缀裁剪不是缺口，不能凭空造 gap");
assert.ok(
  !executionFiles(burst.executionId).includes("frames.jsonl"),
  "日志 ACK 覆盖全部已产出帧之后，durable outbox 才清理",
);
pass(
  `R2 正证：1.8 MB 快速输出共 ${burstLog.producedThroughSequence} 帧，终态 ACK 时已确认 ${ackedAtSettle} 帧（产出位点 ${producedAtSettle}），最终 truncated + availableFrom=${burstLog.availableFromSequence}`,
);

// R2 反证：终态 ACK 后立刻重启 Worker，遗留帧仍能被新一代连接补送。
const restarted = submit(nextHolder, generation, "head -c 1800000 /dev/zero | tr '\\0' 'y'", 1000);
const beforeRestartWorker = makeDispatcher();
round(beforeRestartWorker);
await burstExited(restarted.executionId);
let restartSettled = false;
for (let index = 0; index < 400; index++) {
  round(beforeRestartWorker);
  if (beforeRestartWorker.registry.runs.get(restarted.executionId)?.settled === true) {
    restartSettled = true;
    break;
  }
  await suspend(1);
}
const producedBeforeRestart = view(restarted.executionId, nextHolder).producedThroughSequence ?? 0;
const acknowledgedBeforeRestart =
  view(restarted.executionId, nextHolder).acknowledgedThroughSequence ?? 0;
assert.ok(restartSettled, "终态必须先被 ACK，再模拟 Worker 重启");
assert.ok(
  executionFiles(restarted.executionId).includes("frames.jsonl"),
  "终态 ACK 时 outbox 必须还在，否则补送无从谈起",
);
// 真实重启：新连接代次 + 新登记表实例，共用同一个 state-dir。
session = openWorker({ ...wire, attemptId: randomUUID() }, firstHolder).session;
seq = 0;
exchange();
const successor = makeDispatcher();
for (let index = 0; index < 400; index++) {
  round(successor);
  if (!executionFiles(restarted.executionId).includes("claim.json")) break;
  await suspend(1);
}
const restartedView = view(restarted.executionId, nextHolder);
const restartedLog = readExecutionLog(
  {
    ...key,
    executionId: restarted.executionId,
    cursor: {
      executionId: restarted.executionId,
      nextSequence: (restartedView.availableFromSequence ?? 1) - 1,
    },
    limitBytes: 65536,
  },
  nextHolder,
);
assert.equal(restartedLog.logState, "truncated");
assert.equal(restartedLog.acknowledgedThroughSequence, restartedLog.producedThroughSequence);
assert.ok(
  (restartedLog.acknowledgedThroughSequence ?? 0) > acknowledgedBeforeRestart,
  `重启后必须把剩余帧补送到宿主：重启前已确认 ${acknowledgedBeforeRestart}，重启后 ${restartedLog.acknowledgedThroughSequence}`,
);
assert.ok(!executionFiles(restarted.executionId).includes("result.json"));
pass(
  `R2 反证：终态 ACK 后立即重启 Worker，新一代连接把已确认前缀 ${acknowledgedBeforeRestart} → ${restartedLog.acknowledgedThroughSequence}（产出位点 ${producedBeforeRestart} → ${restartedLog.producedThroughSequence}）补送完`,
);

console.log(`execution-accept-fixes-2: PASS (${checks.length} checks)`);
rmSync(stateDirectory, { recursive: true, force: true });
