import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { ID_PREFIXES, newId } from "../contracts/ids";
import {
  executionCancelInputSchema,
  executionLogReadInputSchema,
  executionReadInputSchema,
  executionSubmitInputSchema,
  REMOTE_FAILURE_REASONS,
} from "../contracts/remote";
import type {
  ExecutionCancelInput,
  ExecutionCancellationView,
  ExecutionLogReadInput,
  ExecutionLogReadView,
  ExecutionReadInput,
  ExecutionSubmitInput,
  ExecutionView,
  RemoteOperation,
  RemoteResultPayload,
} from "../contracts/remote";
import { db, sqlite } from "../db";
import { diagnosticEvent, localExecution } from "../db/schema";
import type { AgentRemoteContext } from "./lease";
import {
  assertAgentContext,
  assertExecutionContinuity,
  assertExecutionWrite,
  assertRemoteScope,
  payloadHash,
} from "./lease";
import { environmentTarget } from "./environment-target";
import {
  LocalProviderError,
  liveProcessesFor,
  localProcessFor,
  readRootRelative,
  registerLocalProcess,
  removeSandboxProfile,
  resolveRootRelativePath,
  sandboxLaunch,
  signalProcessGroup,
  startTokenOf,
  unregisterLocalProcess,
  writeRootRelative,
} from "./local-sandbox";
import { environmentHealth, localRootBase, readyLocalRoot } from "./local-runtime";
import { execContainer, spawnContainerExec } from "./container-runtime";
import {
  ContainerProviderError,
  containerExecutionPid,
  containerHealth,
  containerIdForExecution,
  containerProcessList,
  containerReadFile,
  containerRelativePath,
  containerSignalProcess,
  containerWriteFile,
  readyContainerTarget,
} from "./container-provider";
import { RemoteError } from "./remote-errors";

type LocalExecution = typeof localExecution.$inferSelect;
type FailureReason = (typeof REMOTE_FAILURE_REASONS)[number];

const MAX_ACTIVE_PER_ENVIRONMENT = 32;
const DISPATCH_DEADLINE_MS = 60_000;
const STDOUT_LIMIT = 65536;
const STDERR_LIMIT = 8192;
const COMMAND_LIMIT = 1024;

function keyOf(row: LocalExecution) {
  return { projectId: row.projectId, environmentId: row.environmentId };
}

function truncateUtf8(value: string, maxBytes: number): { text: string; truncated: boolean } {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.byteLength <= maxBytes) return { text: value, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buffer[end] ?? 0) >= 0x80 && (buffer[end] ?? 0) < 0xc0) end -= 1;
  return { text: buffer.subarray(0, end).toString("utf8"), truncated: true };
}

function cancellationView(row: LocalExecution): ExecutionCancellationView {
  if (row.cancelId === null) throw new RemoteError("cancellation_not_found");
  return {
    projectId: row.projectId,
    environmentId: row.environmentId,
    cancelId: row.cancelId as ExecutionCancellationView["cancelId"],
    executionId: row.id as ExecutionCancellationView["executionId"],
    state: row.cancelState ?? "requested",
    requestedAt: (row.cancelRequestedAt ?? row.createdAt).toISOString(),
    deliveredAt: row.cancelDeliveredAt?.toISOString() ?? null,
    exitedAt: row.cancelExitedAt?.toISOString() ?? null,
    signalOutcome: row.cancelSignalOutcome ?? "none",
    failureReason: row.cancelFailureReason ?? null,
  };
}

function executionView(row: LocalExecution, ctx: AgentRemoteContext): ExecutionView {
  const authority = assertExecutionContinuity(
    {
      projectId: row.projectId,
      environmentId: row.environmentId,
      authorizationGeneration: row.authorizationGeneration,
      holderInstanceId: row.holderInstanceId,
    },
    ctx,
  );
  return {
    ...keyOf(row),
    executionId: row.id as ExecutionView["executionId"],
    machineId: null,
    authorizationGeneration: row.authorizationGeneration,
    holderInstanceId: row.holderInstanceId,
    authority: authority
      ? authority.holderInstanceId === row.holderInstanceId &&
        authority.generation === row.authorizationGeneration
        ? "holder"
        : "inherited"
      : "history",
    currentAuthorizationGeneration: authority?.generation ?? null,
    runId: row.runId,
    chatId: row.chatId,
    requestId: row.requestId,
    operation: row.operationJson,
    state: row.state,
    createdAt: row.createdAt.toISOString(),
    dispatchDeadlineAt: row.dispatchDeadlineAt.toISOString(),
    runtimeDeadlineAt: null,
    maxRuntimeMs: null,
    dispatchConnectionGeneration: null,
    dispatchSeq: null,
    dispatchedAt: null,
    drainedAt: null,
    payloadHash: row.payloadHash,
    terminalAt: row.terminalAt?.toISOString() ?? null,
    failureReason: row.failureReason ?? null,
    recoveryReason: null,
    result: row.terminalAt ? (row.resultJson ?? null) : null,
    logState: "none",
    producedThroughSequence: null,
    acknowledgedThroughSequence: null,
    availableFromSequence: null,
    cancellation: row.cancelId ? cancellationView(row) : null,
  };
}

function findByRequest(holderInstanceId: string, requestId: string) {
  return db
    .select()
    .from(localExecution)
    .where(
      and(
        eq(localExecution.holderInstanceId, holderInstanceId),
        eq(localExecution.requestId, requestId),
      ),
    )
    .get();
}

function findExecution(input: { projectId: string; environmentId: string; executionId: string }) {
  return db
    .select()
    .from(localExecution)
    .where(
      and(
        eq(localExecution.id, input.executionId),
        eq(localExecution.projectId, input.projectId),
        eq(localExecution.environmentId, input.environmentId),
      ),
    )
    .get();
}

type SupervisorTarget =
  | {
      kind: "localmachine" | "worktree";
      incarnation: number;
      realRoot: string;
      worktreeBase?: string;
    }
  | { kind: "container"; incarnation: number; containerId: string; workDirectory: string };

function assertSupervisorTarget(key: { projectId: string; environmentId: string }): void {
  const target = environmentTarget(key.projectId, key.environmentId);
  if (
    !target ||
    (target.kind !== "localmachine" && target.kind !== "worktree" && target.kind !== "container")
  ) {
    throw new RemoteError("forbidden");
  }
}

/** Resolves the execution backend for one target; container targets never fall back to host. */
function resolveSupervisorTarget(key: {
  projectId: string;
  environmentId: string;
}): SupervisorTarget {
  const kind = environmentTarget(key.projectId, key.environmentId)?.kind;
  if (kind === "container") {
    const ready = readyContainerTarget(key);
    return {
      kind: "container",
      incarnation: ready.incarnation,
      containerId: ready.containerId,
      workDirectory: ready.workDirectory,
    };
  }
  const ready = readyLocalRoot(key);
  return {
    kind: kind === "worktree" ? "worktree" : "localmachine",
    incarnation: ready.incarnation,
    realRoot: ready.realRoot,
    worktreeBase: ready.worktreeBase,
  };
}

export function requestLocalExecution(
  raw: ExecutionSubmitInput,
  ctx: AgentRemoteContext,
): ExecutionView {
  const input = executionSubmitInputSchema.parse(raw);
  const submitted = sqlite
    .transaction(() => {
      assertRemoteScope(input, ctx);
      assertSupervisorTarget(input);
      assertExecutionWrite(input, input.authorizationGeneration, ctx, input.operation);
      const existing = findByRequest(ctx.instanceId, input.requestId);
      if (existing) {
        if (existing.payloadHash !== payloadHash(input.operation)) {
          throw new RemoteError("remote_request_conflict");
        }
        assertExecutionContinuity(existing, ctx);
        return { id: existing.id, created: false };
      }
      const active = db
        .select({ total: sql<number>`count(*)` })
        .from(localExecution)
        .where(
          and(
            eq(localExecution.projectId, input.projectId),
            eq(localExecution.environmentId, input.environmentId),
            isNull(localExecution.terminalAt),
          ),
        )
        .get();
      if ((active?.total ?? 0) >= MAX_ACTIVE_PER_ENVIRONMENT) {
        throw new RemoteError("too_many_requests");
      }
      const target = resolveSupervisorTarget(input);
      preflightOperation(input.operation, target);
      const id = newId(ID_PREFIXES.execution);
      db.insert(localExecution)
        .values({
          id,
          projectId: input.projectId,
          environmentId: input.environmentId,
          incarnation: target.incarnation,
          authorizationGeneration: input.authorizationGeneration,
          holderInstanceId: ctx.instanceId,
          runId: ctx.runId,
          chatId: ctx.chatId,
          requestId: input.requestId,
          payloadHash: payloadHash(input.operation),
          operationJson: input.operation,
          state: "queued",
          createdAt: ctx.now,
          dispatchDeadlineAt: new Date(ctx.now.getTime() + DISPATCH_DEADLINE_MS),
        })
        .run();
      db.insert(diagnosticEvent)
        .values({
          id: newId(ID_PREFIXES.diagnostic),
          at: ctx.now,
          level: "info",
          event: "local.execution.queued",
          requestId: ctx.requestId,
          projectId: input.projectId,
          message: "本机执行已入队",
        })
        .run();
      return { id, created: true };
    })
    .immediate();
  if (submitted.created) {
    setTimeout(() => {
      void runLocalExecution(submitted.id);
    }, 0);
  }
  const row = findExecution({
    projectId: input.projectId,
    environmentId: input.environmentId,
    executionId: submitted.id,
  });
  if (!row) throw new RemoteError("not_found");
  return executionView(row, ctx);
}

function preflightOperation(operation: RemoteOperation, target: SupervisorTarget): void {
  const checkPath = (path: string) => {
    if (target.kind === "container") {
      containerRelativePath(path);
    } else {
      resolveRootRelativePath(target.realRoot, path);
    }
  };
  if (operation.kind === "shell") {
    if (operation.command.trim().length === 0) {
      throw new RemoteError("validation_failed");
    }
    if (operation.cwd !== undefined) checkPath(operation.cwd);
    return;
  }
  if (operation.kind === "file_read" || operation.kind === "file_write") {
    checkPath(operation.path);
  }
}

export function getLocalExecution(raw: ExecutionReadInput, ctx: AgentRemoteContext): ExecutionView {
  const input = executionReadInputSchema.parse(raw);
  assertRemoteScope(input, ctx);
  const row = findExecution(input);
  if (!row) throw new RemoteError("not_found");
  return executionView(row, ctx);
}

/** 本机结果完整落在 result 里，没有逐帧流；`workerOnline` 复用本机 health 事实。 */
export function readLocalExecutionLog(
  raw: ExecutionLogReadInput,
  ctx: AgentRemoteContext,
): ExecutionLogReadView {
  const input = executionLogReadInputSchema.parse(raw);
  assertRemoteScope(input, ctx);
  const row = findExecution(input);
  if (!row) throw new RemoteError("not_found");
  assertExecutionContinuity(row, ctx);
  return {
    projectId: row.projectId,
    environmentId: row.environmentId,
    executionId: row.id as ExecutionLogReadView["executionId"],
    frames: [],
    nextCursor: { executionId: row.id as ExecutionLogReadView["executionId"], nextSequence: 1 },
    availableFromSequence: null,
    acknowledgedThroughSequence: null,
    producedThroughSequence: null,
    gapRanges: [],
    logState: "none",
    hasMore: false,
    workerOnline:
      environmentTarget(row.projectId, row.environmentId)?.kind === "container"
        ? containerHealth(row.projectId, row.environmentId).state === "ready"
        : environmentHealth(row.projectId, row.environmentId).state === "ready",
  };
}

/**
 * 本机取消只做一次合法尝试：信号只发给身份可证的进程（pid + start token），
 * `delivered` 不等于已停止，退出事实由 exit handler 回写。
 */
export function enqueueLocalCancellation(
  raw: ExecutionCancelInput,
  ctx: AgentRemoteContext,
): ExecutionCancellationView {
  const input = executionCancelInputSchema.parse(raw);
  return sqlite
    .transaction(() => {
      assertAgentContext(input, ctx);
      const row = findExecution(input);
      if (!row) throw new RemoteError("cancellation_not_found");
      assertExecutionWrite(input, input.authorizationGeneration, ctx);
      if (row.cancelId !== null) return cancellationView(row);
      const cancelId = newId(ID_PREFIXES.cancellation);
      const requestedAt = ctx.now;
      if (row.terminalAt !== null) {
        const update = {
          cancelId,
          cancelState: "already_exited" as const,
          cancelSignalOutcome: "none" as const,
          cancelRequestedAt: requestedAt,
          cancelDeliveredAt: requestedAt,
          cancelExitedAt: row.terminalAt,
        };
        db.update(localExecution).set(update).where(eq(localExecution.id, row.id)).run();
        return cancellationView({ ...row, ...update });
      }
      if (environmentTarget(row.projectId, row.environmentId)?.kind === "container") {
        const containerId = containerIdForExecution(keyOf(row));
        const pid = containerId === null ? null : containerExecutionPid(containerId, row.id);
        let delivered = false;
        if (containerId !== null && pid !== null) {
          try {
            containerSignalProcess(containerId, pid, input.policy === "kill" ? "KILL" : "TERM");
            delivered = true;
          } catch {
            delivered = false;
          }
        }
        const update = {
          cancelId,
          cancelState: delivered ? ("delivered" as const) : ("failed" as const),
          cancelSignalOutcome: delivered
            ? input.policy === "kill"
              ? ("kill_delivered" as const)
              : ("term_delivered" as const)
            : ("none" as const),
          cancelFailureReason: delivered ? null : ("signal_failed" as const),
          cancelRequestedAt: requestedAt,
          cancelDeliveredAt: delivered ? requestedAt : null,
        };
        db.update(localExecution).set(update).where(eq(localExecution.id, row.id)).run();
        return cancellationView({ ...row, ...update });
      }
      if (row.pid === null) {
        const terminal = terminalFields(row.operationJson, requestedAt, "cancelled");
        const update = {
          ...terminal,
          cancelId,
          cancelState: "already_exited" as const,
          cancelSignalOutcome: "none" as const,
          cancelRequestedAt: requestedAt,
          cancelDeliveredAt: requestedAt,
        };
        db.update(localExecution).set(update).where(eq(localExecution.id, row.id)).run();
        return cancellationView({ ...row, ...update });
      }
      const live = localProcessFor(row.id);
      const pid = live?.pid ?? row.pid;
      const pgid = live?.pgid ?? row.processGroupId;
      const expected = live?.startToken ?? row.pidStart;
      const observed = pid === null ? null : startTokenOf(pid);
      if (pid === null || pgid === null || expected === null || observed !== expected) {
        // 进程身份不可证时不能假装已经停止；只记录失败意图，执行仍按未确认处理。
        const update = {
          cancelId,
          cancelState: "failed" as const,
          cancelSignalOutcome: "none" as const,
          cancelFailureReason: "signal_failed" as const,
          cancelRequestedAt: requestedAt,
        };
        db.update(localExecution).set(update).where(eq(localExecution.id, row.id)).run();
        return cancellationView({ ...row, ...update });
      }
      const signal = input.policy === "kill" ? "SIGKILL" : "SIGTERM";
      const delivered = signalProcessGroup(pid, pgid, signal);
      const outcome = delivered
        ? signal === "SIGKILL"
          ? "kill_delivered"
          : "term_delivered"
        : "none";
      const update = {
        cancelId,
        cancelState: delivered ? ("delivered" as const) : ("failed" as const),
        cancelSignalOutcome: outcome,
        cancelFailureReason: delivered ? null : ("signal_failed" as const),
        cancelRequestedAt: requestedAt,
        cancelDeliveredAt: delivered ? requestedAt : null,
      };
      db.update(localExecution).set(update).where(eq(localExecution.id, row.id)).run();
      return cancellationView({ ...row, ...update });
    })
    .immediate();
}

function terminalFields(operation: RemoteOperation, now: Date, failureReason: FailureReason) {
  return {
    state: "failed" as const,
    failureReason,
    terminalAt: now,
    resultJson: { kind: operation.kind, failureReason } as RemoteResultPayload,
  };
}

type TerminalFields = {
  state: "succeeded" | "failed";
  failureReason: FailureReason | null;
  terminalAt: Date;
  resultJson: RemoteResultPayload;
  cancelState?: "exited_observed";
  cancelExitedAt?: Date;
};

function finalize(id: string, fields: TerminalFields): void {
  db.update(localExecution)
    .set(fields)
    .where(and(eq(localExecution.id, id), isNull(localExecution.terminalAt)))
    .run();
  unregisterLocalProcess(id);
}

function appendChunk(chunks: Buffer[], chunk: Buffer, limit: number): boolean {
  const current = chunks.reduce((total, entry) => total + entry.byteLength, 0);
  if (current >= limit) return true;
  const room = limit - current;
  chunks.push(chunk.byteLength <= room ? chunk : chunk.subarray(0, room));
  return chunk.byteLength > room;
}

function providerFailureReason(error: unknown): FailureReason {
  if (error instanceof ContainerProviderError || error instanceof LocalProviderError) {
    return error.code === "machine_unavailable"
      ? "capability_unavailable"
      : error.code === "directory_unavailable"
        ? "directory_unavailable"
        : "executor_error";
  }
  return "executor_error";
}

/** Supervisor 侧的执行体：进程与文件操作都在这里跑，终态只写一次。 */
export async function runLocalExecution(executionId: string): Promise<void> {
  const row = db.select().from(localExecution).where(eq(localExecution.id, executionId)).get();
  if (!row || row.state !== "queued") return;
  let target: SupervisorTarget;
  try {
    target = resolveSupervisorTarget(keyOf(row));
  } catch (error) {
    const failureReason = providerFailureReason(error);
    finalize(executionId, {
      state: "failed",
      failureReason,
      terminalAt: new Date(),
      resultJson: { kind: row.operationJson.kind, failureReason },
    });
    return;
  }
  try {
    const operation = row.operationJson;
    if (operation.kind === "shell") {
      if (target.kind === "container") {
        runContainerShell(row, target, operation);
      } else {
        runShell(row, target, operation);
      }
      return;
    }
    const payload =
      target.kind === "container"
        ? runContainerImmediate(target, operation)
        : runImmediate(row, target.realRoot, operation);
    finalize(executionId, {
      state: "succeeded",
      failureReason: null,
      terminalAt: new Date(),
      resultJson: payload,
    });
  } catch (error) {
    const failureReason = providerFailureReason(error);
    finalize(executionId, {
      state: "failed",
      failureReason,
      terminalAt: new Date(),
      resultJson: { kind: row.operationJson.kind, failureReason },
    });
  }
}

function runContainerImmediate(
  target: Extract<SupervisorTarget, { kind: "container" }>,
  operation: Exclude<RemoteOperation, { kind: "shell" }>,
): RemoteResultPayload {
  switch (operation.kind) {
    case "file_read": {
      const read = containerReadFile(
        target.containerId,
        target.workDirectory,
        operation.path,
        operation.maxBytes,
      );
      return { kind: "file_read", content: read.content, truncated: read.truncated };
    }
    case "file_write": {
      const bytesWritten = containerWriteFile(
        target.containerId,
        target.workDirectory,
        operation.path,
        operation.content,
        operation.mode,
      );
      return { kind: "file_write", bytesWritten };
    }
    case "process_list": {
      const listed = containerProcessList(target.containerId, operation.limit);
      return { kind: "process_list", items: listed.items, truncated: listed.truncated };
    }
    case "process_signal": {
      containerSignalProcess(target.containerId, operation.pid, operation.signal);
      return {
        kind: "process_signal",
        pid: operation.pid,
        signal: operation.signal,
        delivered: true,
      };
    }
  }
}

/** Runs the shell inside the container. The wrapper writes its container pid before exec. */
function runContainerShell(
  row: LocalExecution,
  target: Extract<SupervisorTarget, { kind: "container" }>,
  operation: Extract<RemoteOperation, { kind: "shell" }>,
): void {
  const cwd = containerRelativePath(operation.cwd ?? target.workDirectory);
  const pidFile = `.sprout/exec/${row.id}.pid`;
  const child = spawnContainerExec(
    target.containerId,
    [
      "/bin/sh",
      "-c",
      'umask 077; mkdir -p .sprout/exec && echo $$ > "$1" && cd "$2" && exec /bin/sh -c "$3"',
      "sh",
      pidFile,
      cwd,
      operation.command,
    ],
    { workdir: "/workspace" },
  );
  const pid = waitForContainerPid(target.containerId, pidFile, 2000) ?? child.pid;
  if (pid === undefined || pid === null) {
    child.kill("SIGKILL");
    throw new ContainerProviderError("machine_unavailable", "无法启动容器进程");
  }
  db.update(localExecution)
    .set({
      state: "running",
      pid,
      pidStart: `container:${target.containerId}`,
      processGroupId: pid,
    })
    .where(and(eq(localExecution.id, row.id), isNull(localExecution.terminalAt)))
    .run();
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let stdoutTruncated = false;
  let stderrTruncated = false;
  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutTruncated = appendChunk(stdout, chunk, STDOUT_LIMIT) || stdoutTruncated;
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTruncated = appendChunk(stderr, chunk, STDERR_LIMIT) || stderrTruncated;
  });
  child.on("error", () => {
    finalize(row.id, {
      state: "failed",
      failureReason: "executor_error",
      terminalAt: new Date(),
      resultJson: { kind: "shell", failureReason: "executor_error" },
    });
  });
  child.on("close", (code) => {
    const current = db.select().from(localExecution).where(eq(localExecution.id, row.id)).get();
    if (!current || current.terminalAt !== null) return;
    const cancelled =
      current.cancelState === "delivered" ||
      current.cancelState === "requested" ||
      current.state === "draining";
    const exited = code !== null;
    const now = new Date();
    const payload = {
      kind: "shell" as const,
      pid,
      exited,
      exitCode: exited ? code : null,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
      truncated: stdoutTruncated || stderrTruncated,
    };
    if (exited && code === 0 && !cancelled) {
      finalize(row.id, {
        state: "succeeded",
        failureReason: null,
        terminalAt: now,
        resultJson: payload,
      });
      return;
    }
    const failureReason: FailureReason = cancelled ? "cancelled" : "executor_error";
    finalize(row.id, {
      state: "failed",
      failureReason,
      terminalAt: now,
      resultJson: { kind: "shell", failureReason, partial: payload },
      ...(current.cancelState === "delivered"
        ? { cancelState: "exited_observed" as const, cancelExitedAt: now }
        : {}),
    });
    if (!exited && current.cancelState === "delivered") {
      db.update(localExecution)
        .set({ cancelFailureReason: "exit_not_observed" })
        .where(eq(localExecution.id, row.id))
        .run();
    }
  });
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function waitForContainerPid(
  containerId: string,
  pidFile: string,
  timeoutMs: number,
  now: () => number = Date.now,
): number | null {
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    const pid = containerPidAt(containerId, pidFile);
    if (pid !== null) return pid;
    sleepSync(25);
  }
  return null;
}

function containerPidAt(containerId: string, pidFile: string): number | null {
  const result = execContainer(
    containerId,
    ["/bin/sh", "-c", 'cat "$1" 2>/dev/null', "sh", pidFile],
    { workdir: "/workspace" },
  );
  if (result.status !== 0) return null;
  const pid = Number(result.stdout.trim());
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function runImmediate(
  row: LocalExecution,
  realRoot: string,
  operation: Exclude<RemoteOperation, { kind: "shell" }>,
): RemoteResultPayload {
  switch (operation.kind) {
    case "file_read": {
      const read = readRootRelative(realRoot, operation.path, operation.maxBytes);
      return { kind: "file_read", content: read.content, truncated: read.truncated };
    }
    case "file_write": {
      const bytesWritten = writeRootRelative(
        realRoot,
        operation.path,
        operation.content,
        operation.mode,
      );
      return { kind: "file_write", bytesWritten };
    }
    case "process_list": {
      const seen = new Set<number>();
      const items: Array<{ pid: number; command: string }> = [];
      for (const entry of liveProcessesFor(row.projectId, row.environmentId)) {
        seen.add(entry.pid);
        items.push({ pid: entry.pid, command: truncateUtf8(entry.command, COMMAND_LIMIT).text });
      }
      for (const running of db
        .select()
        .from(localExecution)
        .where(
          and(
            eq(localExecution.projectId, row.projectId),
            eq(localExecution.environmentId, row.environmentId),
            eq(localExecution.state, "running"),
            isNull(localExecution.terminalAt),
          ),
        )
        .all()) {
        if (running.pid === null || seen.has(running.pid)) continue;
        if (startTokenOf(running.pid) !== running.pidStart) continue;
        seen.add(running.pid);
        items.push({
          pid: running.pid,
          command: truncateUtf8(
            running.operationJson.kind === "shell" ? running.operationJson.command : "",
            COMMAND_LIMIT,
          ).text,
        });
      }
      items.sort((left, right) => left.pid - right.pid);
      const truncated = items.length > operation.limit;
      return { kind: "process_list", items: items.slice(0, operation.limit), truncated };
    }
    case "process_signal": {
      const live = liveProcessesFor(row.projectId, row.environmentId).find(
        (entry) => entry.pid === operation.pid,
      );
      const durable = db
        .select()
        .from(localExecution)
        .where(
          and(
            eq(localExecution.projectId, row.projectId),
            eq(localExecution.environmentId, row.environmentId),
            eq(localExecution.pid, operation.pid),
            isNull(localExecution.terminalAt),
          ),
        )
        .orderBy(desc(localExecution.createdAt))
        .get();
      const expected = live?.startToken ?? durable?.pidStart ?? null;
      const pgid = live?.pgid ?? durable?.processGroupId ?? null;
      const observed = startTokenOf(operation.pid);
      if (expected === null || pgid === null || observed === null || observed !== expected) {
        throw new LocalProviderError("forbidden", "进程身份不可证");
      }
      const signal =
        operation.signal === "KILL" ? "SIGKILL" : operation.signal === "INT" ? "SIGINT" : "SIGTERM";
      if (!signalProcessGroup(operation.pid, pgid, signal)) {
        throw new LocalProviderError("directory_unavailable", "信号投递失败");
      }
      return {
        kind: "process_signal",
        pid: operation.pid,
        signal: operation.signal,
        delivered: true,
      };
    }
  }
}

function runShell(
  row: LocalExecution,
  target: Extract<SupervisorTarget, { kind: "localmachine" | "worktree" }>,
  operation: Extract<RemoteOperation, { kind: "shell" }>,
): void {
  const realRoot = target.realRoot;
  const cwd =
    operation.cwd === undefined ? realRoot : resolveRootRelativePath(realRoot, operation.cwd);
  if (!statSync(cwd).isDirectory()) {
    throw new LocalProviderError("directory_unavailable", "cwd 不是目录");
  }
  const tmp = join(realRoot, ".tmp");
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  const nodeBin = join(dirname(dirname(process.execPath)), "bin");
  const basePath = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
  const launch = sandboxLaunch({
    root: realRoot,
    base: localRootBase(),
    name: `${row.environmentId}-${row.incarnation}-${row.id}`,
    command: operation.command,
    cwd,
    worktreeBase: target.worktreeBase,
    // The supervisor's environment contains credentials and database URLs.
    // A leased shell gets only what a normal non-interactive process needs.
    env: {
      PATH: `${nodeBin}:${basePath}`,
      HOME: realRoot,
      TMPDIR: tmp,
      LANG: process.env.LANG ?? "en_US.UTF-8",
      LC_ALL: process.env.LC_ALL ?? process.env.LANG ?? "en_US.UTF-8",
      TERM: "dumb",
      SHELL: "/bin/sh",
    },
  });
  const cleanup = () => {
    for (const path of launch.cleanupPaths) removeSandboxProfile(path);
  };
  const seccompFd =
    launch.seccompPath === undefined ? undefined : openSync(launch.seccompPath, "r");
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(launch.exec, launch.args, {
      cwd,
      detached: true,
      stdio:
        seccompFd === undefined
          ? ["ignore", "pipe", "pipe"]
          : ["ignore", "pipe", "pipe", seccompFd],
      env: launch.env,
    });
  } catch (error) {
    cleanup();
    throw error;
  } finally {
    if (seccompFd !== undefined) closeSync(seccompFd);
  }
  const pid = child.pid;
  if (pid === undefined) {
    cleanup();
    throw new LocalProviderError("machine_unavailable", "无法启动本机进程");
  }
  const startToken = startTokenOf(pid) ?? "";
  db.update(localExecution)
    .set({ state: "running", pid, pidStart: startToken, processGroupId: pid })
    .where(and(eq(localExecution.id, row.id), isNull(localExecution.terminalAt)))
    .run();
  registerLocalProcess({
    executionId: row.id,
    projectId: row.projectId,
    environmentId: row.environmentId,
    pid,
    pgid: pid,
    startToken,
    command: operation.command,
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let stdoutTruncated = false;
  let stderrTruncated = false;
  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutTruncated = appendChunk(stdout, chunk, STDOUT_LIMIT) || stdoutTruncated;
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTruncated = appendChunk(stderr, chunk, STDERR_LIMIT) || stderrTruncated;
  });
  child.on("error", () => {
    cleanup();
    finalize(row.id, {
      state: "failed",
      failureReason: "executor_error",
      terminalAt: new Date(),
      resultJson: { kind: "shell", failureReason: "executor_error" },
    });
  });
  child.on("close", (code) => {
    cleanup();
    const current = db.select().from(localExecution).where(eq(localExecution.id, row.id)).get();
    if (!current || current.terminalAt !== null) {
      unregisterLocalProcess(row.id);
      return;
    }
    const cancelled =
      current.cancelState === "delivered" ||
      current.cancelState === "requested" ||
      current.state === "draining";
    const exited = code !== null;
    const now = new Date();
    const payload = {
      kind: "shell" as const,
      pid,
      exited,
      exitCode: exited ? code : null,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
      truncated: stdoutTruncated || stderrTruncated,
    };
    if (exited && code === 0 && !cancelled) {
      finalize(row.id, {
        state: "succeeded",
        failureReason: null,
        terminalAt: now,
        resultJson: payload,
      });
      return;
    }
    const failureReason: FailureReason = cancelled ? "cancelled" : "executor_error";
    finalize(row.id, {
      state: "failed",
      failureReason,
      terminalAt: now,
      resultJson: { kind: "shell", failureReason, partial: payload },
      ...(current.cancelState === "delivered"
        ? { cancelState: "exited_observed" as const, cancelExitedAt: now }
        : {}),
    });
    if (!exited && current.cancelState === "delivered") {
      db.update(localExecution)
        .set({ cancelFailureReason: "exit_not_observed" })
        .where(eq(localExecution.id, row.id))
        .run();
    }
  });
}
