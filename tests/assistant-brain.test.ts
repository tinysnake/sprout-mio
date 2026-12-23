import { afterAll, describe, expect, it } from "vite-plus/test";
import { mkdtempSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ASSISTANT_BRAIN_MAX_ATTEMPTS,
  ASSISTANT_BRAIN_MAX_RETRIES,
  ASSISTANT_BRAIN_RETRY_DELAYS_MS,
  EMPTY_ASSISTANT_BRAIN_USAGE,
  addAssistantBrainUsage,
  assistantBrainRetryDelayMs,
  assistantThinkingSnapshotEffort,
  resolveAssistantBrainProfile,
} from "../src/contracts/assistant-brain";
import { ID_PREFIXES, newId } from "../src/contracts/ids";

const directory = mkdtempSync(join(tmpdir(), "assistant-brain-"));
process.env.DATABASE_URL = join(directory, "brain.sqlite");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");

const { migrateDatabase } = await import("../src/db/migrate");
migrateDatabase();
const { sqlite } = await import("../src/db");
const { createProject } = await import("../src/domain/project");
const {
  addProjectMember,
  createAgentProfile,
  getAgentProfile,
  removeProjectMember,
  updateAgentProfile,
} = await import("../src/domain/agent");
const chats = await import("../src/domain/chat");
const brain = await import("../src/domain/assistant-brain");

const ctx = { userId: "brain-human", requestId: "req_brain_0001" };
const t0 = new Date("2026-12-01T12:00:00.000Z");
let fixtureCounter = 0;

sqlite
  .prepare(
    "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
  )
  .run(ctx.userId, "Brain Human", "brain@test.example");

function setupAssistant(profileInput: Record<string, unknown> = {}) {
  fixtureCounter += 1;
  const project = createProject({ name: `Brain project ${fixtureCounter}` }, ctx);
  const profile = createAgentProfile(
    {
      name: `Brain assistant ${fixtureCounter}`,
      purpose: "assistant",
      model: "foreground-model",
      effort: "medium",
      brainModel: "brain-model",
      brainEffort: "high",
      ...profileInput,
    },
    ctx,
  );
  const leadWorker = createAgentProfile({ name: `Brain lead worker ${fixtureCounter}` }, ctx);
  addProjectMember(project.id, leadWorker.id, ctx);
  addProjectMember(project.id, profile.id, ctx);
  const dm = chats.createDirectChat(project.id, profile.id, ctx).chat;
  return { project, profile, dm };
}

function countRows(table: string): number {
  return (sqlite.prepare(`SELECT count(*) AS count FROM ${table}`).get() as { count: number })
    .count;
}

function messageCount(): number {
  return countRows("message");
}

afterAll(() => {
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("assistant brain profile model resolution (Q9)", () => {
  it("uses host defaults when neither model is configured", () => {
    const resolved = resolveAssistantBrainProfile({ purpose: "assistant" });
    expect(resolved).toEqual({
      enabled: true,
      front: { model: null, thinking: { mode: "model_default" } },
      brain: { model: null, thinking: { mode: "model_default" } },
    });
    expect(assistantThinkingSnapshotEffort({ mode: "model_default" })).toBeNull();
    expect(assistantThinkingSnapshotEffort({ mode: "off" })).toBe("off");
    expect(assistantThinkingSnapshotEffort({ mode: "effort", effort: "high" })).toBe("high");
  });

  it("shares the single configured model, turns foreground thinking off, and uses the paired effort for the brain", () => {
    expect(
      resolveAssistantBrainProfile({
        purpose: "assistant",
        model: "shared-model",
        effort: "medium",
      }),
    ).toEqual({
      enabled: true,
      front: { model: "shared-model", thinking: { mode: "off" } },
      brain: { model: "shared-model", thinking: { mode: "effort", effort: "medium" } },
    });

    expect(
      resolveAssistantBrainProfile({
        purpose: "assistant",
        brainModel: "brain-only",
        brainEffort: "high",
      }),
    ).toEqual({
      enabled: true,
      front: { model: "brain-only", thinking: { mode: "off" } },
      brain: { model: "brain-only", thinking: { mode: "effort", effort: "high" } },
    });
  });

  it("leaves an unspecified single-model effort to the host default instead of inventing a level", () => {
    expect(resolveAssistantBrainProfile({ purpose: "assistant", model: "solo" })).toEqual({
      enabled: true,
      front: { model: "solo", thinking: { mode: "off" } },
      brain: { model: "solo", thinking: { mode: "model_default" } },
    });
    expect(
      resolveAssistantBrainProfile({ purpose: "assistant", brainModel: "solo-brain" }),
    ).toEqual({
      enabled: true,
      front: { model: "solo-brain", thinking: { mode: "off" } },
      brain: { model: "solo-brain", thinking: { mode: "model_default" } },
    });
  });

  it("uses independent foreground and brain model/effort pairs when both models are configured", () => {
    expect(
      resolveAssistantBrainProfile({
        purpose: "assistant",
        model: "foreground-model",
        effort: "low",
        brainModel: "brain-model",
        brainEffort: "high",
      }),
    ).toEqual({
      enabled: true,
      front: { model: "foreground-model", thinking: { mode: "effort", effort: "low" } },
      brain: { model: "brain-model", thinking: { mode: "effort", effort: "high" } },
    });

    expect(
      resolveAssistantBrainProfile({
        purpose: "assistant",
        model: "foreground-model",
        brainModel: "brain-model",
      }),
    ).toEqual({
      enabled: true,
      front: { model: "foreground-model", thinking: { mode: "model_default" } },
      brain: { model: "brain-model", thinking: { mode: "model_default" } },
    });
  });

  it("does not enable brain routing for non-assistant profiles or blank optional fields", () => {
    expect(
      resolveAssistantBrainProfile({
        purpose: "worker",
        model: "worker-model",
        brainModel: "ignored-brain",
      }),
    ).toEqual({ enabled: false });
    expect(
      resolveAssistantBrainProfile({
        purpose: "assistant",
        model: "   ",
        brainModel: " brain-model ",
        brainEffort: " high ",
      }),
    ).toEqual({
      enabled: true,
      front: { model: "brain-model", thinking: { mode: "off" } },
      brain: { model: "brain-model", thinking: { mode: "effort", effort: "high" } },
    });
  });

  it("exposes bounded retry and usage helpers", () => {
    expect(ASSISTANT_BRAIN_RETRY_DELAYS_MS).toEqual([5_000, 30_000]);
    expect(ASSISTANT_BRAIN_MAX_RETRIES).toBe(2);
    expect(ASSISTANT_BRAIN_MAX_ATTEMPTS).toBe(3);
    expect(assistantBrainRetryDelayMs(1)).toBe(5_000);
    expect(assistantBrainRetryDelayMs(2)).toBe(30_000);
    expect(assistantBrainRetryDelayMs(3)).toBeNull();
    expect(
      addAssistantBrainUsage(EMPTY_ASSISTANT_BRAIN_USAGE, {
        inputTokens: 10,
        outputTokens: 4,
        cacheReadTokens: 3,
        cacheWriteTokens: 2,
        totalTokens: 14,
      }),
    ).toEqual({
      inputTokens: 10,
      outputTokens: 4,
      cacheReadTokens: 3,
      cacheWriteTokens: 2,
      totalTokens: 14,
    });
  });
});

describe("assistant profile brain fields persistence", () => {
  it("persists, reads and clears brainModel/brainEffort without changing worker profile semantics", () => {
    const assistant = createAgentProfile(
      {
        name: "Persisted brain assistant",
        purpose: "assistant",
        model: "front",
        effort: "medium",
        brainModel: "brain",
        brainEffort: "high",
      },
      ctx,
    );
    expect(getAgentProfile(assistant.id, ctx)).toMatchObject({
      purpose: "assistant",
      model: "front",
      effort: "medium",
      brainModel: "brain",
      brainEffort: "high",
    });
    const raw = sqlite
      .prepare("SELECT model, effort, brain_model, brain_effort FROM agent_profile WHERE id = ?")
      .get(assistant.id) as Record<string, unknown>;
    expect(raw).toEqual({
      model: "front",
      effort: "medium",
      brain_model: "brain",
      brain_effort: "high",
    });

    const cleared = updateAgentProfile(assistant.id, { brainModel: null, brainEffort: null }, ctx);
    expect(cleared).not.toHaveProperty("brainModel");
    expect(cleared).not.toHaveProperty("brainEffort");
    const rawCleared = sqlite
      .prepare("SELECT model, effort, brain_model, brain_effort FROM agent_profile WHERE id = ?")
      .get(assistant.id) as Record<string, unknown>;
    expect(rawCleared).toEqual({
      model: "front",
      effort: "medium",
      brain_model: null,
      brain_effort: null,
    });

    const worker = createAgentProfile(
      { name: "Plain worker", purpose: "worker", model: "worker-model", effort: "low" },
      ctx,
    );
    expect(worker).not.toHaveProperty("brainModel");
    expect(worker).not.toHaveProperty("brainEffort");
    const rawWorker = sqlite
      .prepare(
        "SELECT model, effort, brain_model, brain_effort, purpose FROM agent_profile WHERE id = ?",
      )
      .get(worker.id) as Record<string, unknown>;
    expect(rawWorker).toEqual({
      model: "worker-model",
      effort: "low",
      brain_model: null,
      brain_effort: null,
      purpose: "worker",
    });
  });

  it("resolves the current profile for an active assistant DM", () => {
    const { dm } = setupAssistant({ model: "front", brainModel: "brain", brainEffort: "high" });
    expect(brain.resolveAssistantBrainModelForChat(dm.id)).toEqual({
      enabled: true,
      front: { model: "front", thinking: { mode: "effort", effort: "medium" } },
      brain: { model: "brain", thinking: { mode: "effort", effort: "high" } },
    });
  });
});

describe("assistant brain task queue, steer, cancellation and results", () => {
  it("lazily creates one persistent brain per assistant DM and queues FIFO tasks", () => {
    const { dm } = setupAssistant();
    expect(brain.getAssistantBrain(dm.id)).toBeNull();
    expect(brain.assistantBrainOverview(dm.id)).toEqual({
      brain: null,
      activeTask: null,
      queuedTasks: [],
      pendingResults: [],
      usage: EMPTY_ASSISTANT_BRAIN_USAGE,
    });

    const first = brain.ensureAssistantBrain(dm.id, t0);
    const second = brain.ensureAssistantBrain(dm.id, t0);
    expect(second.id).toBe(first.id);
    expect(brain.getAssistantBrain(dm.id)?.id).toBe(first.id);

    const task1 = brain.enqueueAssistantBrainTask(
      dm.id,
      {
        brief: "  Plan the release  ",
        context: [{ source: "chat", text: "Latest request" }],
      },
      t0,
    );
    const task2 = brain.enqueueAssistantBrainTask(dm.id, { brief: "Second task" }, t0);
    const task3 = brain.enqueueAssistantBrainTask(dm.id, { brief: "Third task" }, t0);

    expect(task1).toMatchObject({
      brainId: first.id,
      sequence: 1,
      status: "queued",
      brief: "Plan the release",
      context: [{ source: "chat", text: "Latest request" }],
      model: "brain-model",
      effort: "high",
      attemptCount: 0,
      usage: EMPTY_ASSISTANT_BRAIN_USAGE,
    });
    expect([task1.sequence, task2.sequence, task3.sequence]).toEqual([1, 2, 3]);
    expect(brain.listAssistantBrainTasks(dm.id).map((task) => task.id)).toEqual([
      task1.id,
      task2.id,
      task3.id,
    ]);
    expect(brain.nextQueuedAssistantBrainTask(dm.id)?.id).toBe(task1.id);
    expect(brain.getActiveAssistantBrainTask(dm.id)).toBeNull();
    expect(brain.listAssistantBrainEvents(dm.id).map((event) => event.payload.kind)).toEqual([
      "task_queued",
      "task_queued",
      "task_queued",
    ]);
  });

  it("allows one active task, queues while busy, accepts steer only on active tasks, and advances FIFO after cancellation", () => {
    const { dm } = setupAssistant();
    const messagesBefore = messageCount();
    const task1 = brain.enqueueAssistantBrainTask(dm.id, { brief: "First" }, t0);
    const task2 = brain.enqueueAssistantBrainTask(dm.id, { brief: "Second" }, t0);
    const task3 = brain.enqueueAssistantBrainTask(dm.id, { brief: "Third" }, t0);

    const claimed = brain.claimNextAssistantBrainTask(dm.id, t0);
    expect(claimed?.task.id).toBe(task1.id);
    expect(claimed?.task).toMatchObject({
      status: "running",
      attemptCount: 1,
      model: "brain-model",
      effort: "high",
    });
    expect(claimed?.attempt).toMatchObject({
      taskId: task1.id,
      attemptNumber: 1,
      status: "running",
      model: "brain-model",
      effort: "high",
    });
    expect(brain.claimNextAssistantBrainTask(dm.id, t0)).toBeNull();

    const steer = brain.appendAssistantBrainSteer(task1.id, "  Also mention rollback  ", t0);
    expect(steer).toMatchObject({ taskId: task1.id, sequence: 1, body: "Also mention rollback" });
    brain.appendAssistantBrainSteer(task1.id, "And owners", t0);
    expect(brain.listAssistantBrainSteers(task1.id).map((item) => item.body)).toEqual([
      "Also mention rollback",
      "And owners",
    ]);
    expect(() => brain.appendAssistantBrainSteer(task2.id, "Too early", t0)).toThrow(
      "只有活跃大脑任务可以追加 steer 输入",
    );

    const cancelled = brain.cancelAssistantBrainTask(task1.id, "user", t0);
    expect(cancelled).toMatchObject({
      id: task1.id,
      status: "cancelled",
      cancelReason: "user",
      errorCode: null,
      errorMessage: null,
      nextAttemptAt: null,
    });
    expect(cancelled.finishedAt).toBe(t0.toISOString());
    expect(brain.cancelAssistantBrainTask(task1.id, "user", t0)).toEqual(cancelled);
    expect(brain.listAssistantBrainAttempts(task1.id)[0]?.status).toBe("cancelled");
    expect(brain.getAssistantBrainResultForTask(task1.id)).toBeNull();
    expect(brain.getAssistantBrainTask(task2.id).status).toBe("queued");
    expect(brain.getAssistantBrainTask(task3.id).status).toBe("queued");

    // Cancelling a queued item only removes that item; the FIFO head is unchanged.
    const cancelledQueued = brain.cancelAssistantBrainTask(task3.id, "user", t0);
    expect(cancelledQueued).toMatchObject({ status: "cancelled", attemptCount: 0 });
    expect(brain.nextQueuedAssistantBrainTask(dm.id)?.id).toBe(task2.id);

    const second = brain.claimNextAssistantBrainTask(dm.id, t0);
    expect(second?.task.id).toBe(task2.id);
    const completed = brain.completeAssistantBrainAttempt(
      task2.id,
      {
        attemptNumber: 1,
        result: { kind: "message", text: "Release plan ready" },
        usage: {
          inputTokens: 100,
          outputTokens: 40,
          cacheReadTokens: 20,
          cacheWriteTokens: 5,
          totalTokens: 140,
        },
      },
      new Date(t0.getTime() + 1_000),
    );
    expect(completed.task).toMatchObject({
      status: "completed",
      attemptCount: 1,
      usage: {
        inputTokens: 100,
        outputTokens: 40,
        cacheReadTokens: 20,
        cacheWriteTokens: 5,
        totalTokens: 140,
      },
    });
    expect(completed.attempt.status).toBe("succeeded");
    expect(completed.result).toMatchObject({
      taskId: task2.id,
      sequence: 1,
      result: { kind: "message", text: "Release plan ready" },
      deliveryStatus: "pending",
      deliveredAt: null,
      acknowledgedAt: null,
      supersededAt: null,
      answeredByTaskId: null,
    });
    expect(brain.claimNextAssistantBrainTask(dm.id, t0)).toBeNull();
    expect(messageCount()).toBe(messagesBefore);
    expect(brain.assistantBrainOverview(dm.id).activeTask).toBeNull();
    expect(brain.assistantBrainOverview(dm.id).usage.inputTokens).toBe(100);

    const delivered = brain.markAssistantBrainResultDelivered(
      completed.result.id,
      new Date(t0.getTime() + 2_000),
    );
    expect(delivered.deliveryStatus).toBe("delivered");
    expect(brain.markAssistantBrainResultDelivered(completed.result.id)).toEqual(delivered);
    expect(() => brain.supersedeAssistantBrainResult(completed.result.id, "stale")).toThrow(
      "只有待投递结果可以标记过期作废",
    );
    const acknowledged = brain.acknowledgeAssistantBrainResult(
      completed.result.id,
      new Date(t0.getTime() + 3_000),
    );
    expect(acknowledged.deliveryStatus).toBe("acknowledged");
    expect(brain.acknowledgeAssistantBrainResult(completed.result.id)).toEqual(acknowledged);
    expect(brain.listAssistantBrainEvents(dm.id).map((event) => event.payload.kind)).toEqual([
      "task_queued",
      "task_queued",
      "task_queued",
      "task_started",
      "task_steered",
      "task_steered",
      "task_cancelled",
      "task_cancelled",
      "task_started",
      "task_completed",
      "result_delivered",
      "result_acknowledged",
    ]);
  });

  it("links a question result to one continuation task and keeps question/message results out of public messages", () => {
    const { dm } = setupAssistant();
    const messagesBefore = messageCount();
    const questionTask = brain.enqueueAssistantBrainTask(dm.id, { brief: "Need a choice" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    const question = brain.completeAssistantBrainAttempt(
      questionTask.id,
      {
        attemptNumber: 1,
        result: { kind: "question", text: "Which environment?" },
      },
      t0,
    );
    expect(question.result.result.kind).toBe("question");
    expect(brain.listPendingAssistantBrainResults(dm.id).map((item) => item.id)).toEqual([
      question.result.id,
    ]);
    expect(messageCount()).toBe(messagesBefore);

    // A question can only be answered by a newly enqueued task in the same brain.
    const continuation = brain.enqueueAssistantBrainTask(
      dm.id,
      {
        brief: "Use staging",
        replyToResultId: question.result.id,
      },
      new Date(t0.getTime() + 1_000),
    );
    expect(continuation.sequence).toBe(2);
    expect(brain.getAssistantBrainResult(question.result.id).answeredByTaskId).toBe(
      continuation.id,
    );
    expect(() =>
      brain.enqueueAssistantBrainTask(
        dm.id,
        { brief: "Duplicate answer", replyToResultId: question.result.id },
        new Date(t0.getTime() + 2_000),
      ),
    ).toThrow("只能回答本大脑中尚未回答的澄清问题");
    expect(brain.listAssistantBrainTasks(dm.id)).toHaveLength(2);

    expect(brain.claimNextAssistantBrainTask(dm.id, new Date(t0.getTime() + 3_000))?.task.id).toBe(
      continuation.id,
    );
    const answer = brain.completeAssistantBrainAttempt(
      continuation.id,
      {
        attemptNumber: 1,
        result: { kind: "message", text: "Staging selected" },
      },
      new Date(t0.getTime() + 4_000),
    );
    expect(answer.result.sequence).toBe(2);
    expect(messageCount()).toBe(messagesBefore);

    // Message results are not clarification questions and cannot be answered by task linking.
    expect(() =>
      brain.enqueueAssistantBrainTask(dm.id, {
        brief: "Impossible reply",
        replyToResultId: answer.result.id,
      }),
    ).toThrow("只能回答本大脑中尚未回答的澄清问题");
    expect(brain.listAssistantBrainTasks(dm.id)).toHaveLength(2);

    // A pending result can be superseded atomically and then cannot be delivered/acknowledged.
    const pending = brain.enqueueAssistantBrainTask(dm.id, { brief: "Stale answer" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    const stale = brain.completeAssistantBrainAttempt(
      pending.id,
      { attemptNumber: 1, result: { kind: "message", text: "Old answer" } },
      t0,
    );
    expect(() => brain.acknowledgeAssistantBrainResult(stale.result.id)).toThrow(
      "只有已投递结果可以确认",
    );
    const superseded = brain.supersedeAssistantBrainResult(stale.result.id, "newer context", t0);
    expect(superseded).toMatchObject({
      deliveryStatus: "superseded",
      deliveredAt: null,
      acknowledgedAt: null,
      supersededReason: "newer context",
    });
    expect(superseded.supersededAt).toBe(t0.toISOString());
    expect(brain.supersedeAssistantBrainResult(stale.result.id, "ignored", t0)).toEqual(superseded);
    expect(() => brain.markAssistantBrainResultDelivered(stale.result.id)).toThrow(
      "只有待投递结果可以标记已投递",
    );
    expect(messageCount()).toBe(messagesBefore);
  });
});

describe("assistant brain bounded retries and terminal failures", () => {
  it("retries transient failures with 5s/30s backoff, aggregates usage, and ends in explicit failure after 3 attempts", () => {
    const { dm } = setupAssistant();
    const task1 = brain.enqueueAssistantBrainTask(dm.id, { brief: "Retry me" }, t0);
    const task2 = brain.enqueueAssistantBrainTask(dm.id, { brief: "Next in queue" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);

    const usage1 = {
      inputTokens: 10,
      outputTokens: 3,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
      totalTokens: 13,
    };
    const firstFailure = brain.failAssistantBrainAttempt(
      task1.id,
      {
        attemptNumber: 1,
        failure: { code: "network_timeout", message: " temporary ", transient: true },
        usage: usage1,
      },
      t0,
    );
    expect(firstFailure.outcome).toBe("retrying");
    expect(firstFailure.task).toMatchObject({
      status: "retrying",
      attemptCount: 1,
      errorCode: "network_timeout",
      errorMessage: "temporary",
      usage: usage1,
    });
    expect(firstFailure.nextAttemptAt).toBe(
      new Date(t0.getTime() + ASSISTANT_BRAIN_RETRY_DELAYS_MS[0]).toISOString(),
    );
    expect(firstFailure.attempt).toMatchObject({
      status: "failed",
      attemptNumber: 1,
      errorCode: "network_timeout",
      usage: usage1,
      finishedAt: t0.toISOString(),
    });
    expect(brain.claimNextAssistantBrainTask(dm.id, t0)).toBeNull();
    expect(() => brain.startAssistantBrainAttempt(task1.id, t0)).toThrow("重试尚未到期");
    expect(brain.appendAssistantBrainSteer(task1.id, "Use cached data", t0).sequence).toBe(1);

    const retryAt = new Date(t0.getTime() + ASSISTANT_BRAIN_RETRY_DELAYS_MS[0]);
    const secondAttempt = brain.startAssistantBrainAttempt(task1.id, retryAt);
    expect(secondAttempt.task).toMatchObject({
      status: "running",
      attemptCount: 2,
      errorCode: null,
      nextAttemptAt: null,
      usage: usage1,
    });
    expect(secondAttempt.attempt).toMatchObject({
      attemptNumber: 2,
      status: "running",
      model: "brain-model",
      effort: "high",
    });

    const usage2 = {
      inputTokens: 20,
      outputTokens: 5,
      cacheReadTokens: 4,
      cacheWriteTokens: 0,
      totalTokens: 25,
    };
    const secondFailure = brain.failAssistantBrainAttempt(
      task1.id,
      {
        attemptNumber: 2,
        failure: { code: "network_timeout", transient: true },
        usage: usage2,
      },
      retryAt,
    );
    expect(secondFailure.outcome).toBe("retrying");
    expect(secondFailure.nextAttemptAt).toBe(
      new Date(retryAt.getTime() + ASSISTANT_BRAIN_RETRY_DELAYS_MS[1]).toISOString(),
    );
    expect(secondFailure.task.usage).toEqual(addAssistantBrainUsage(usage1, usage2));

    const thirdAttemptAt = new Date(retryAt.getTime() + ASSISTANT_BRAIN_RETRY_DELAYS_MS[1]);
    expect(brain.startAssistantBrainAttempt(task1.id, thirdAttemptAt).attempt.attemptNumber).toBe(
      3,
    );
    const usage3 = {
      inputTokens: 30,
      outputTokens: 7,
      cacheReadTokens: 6,
      cacheWriteTokens: 0,
      totalTokens: 37,
    };
    const finalFailure = brain.failAssistantBrainAttempt(
      task1.id,
      {
        attemptNumber: 3,
        failure: { code: "network_timeout", message: "still failing", transient: true },
        usage: usage3,
      },
      thirdAttemptAt,
    );
    expect(finalFailure).toMatchObject({
      outcome: "failed",
      nextAttemptAt: null,
      task: {
        id: task1.id,
        status: "failed",
        attemptCount: 3,
        errorCode: "network_timeout",
        errorMessage: "still failing",
        finishedAt: thirdAttemptAt.toISOString(),
      },
    });
    expect(finalFailure.task.usage).toEqual(
      addAssistantBrainUsage(addAssistantBrainUsage(usage1, usage2), usage3),
    );
    expect(brain.listAssistantBrainAttempts(task1.id).map((attempt) => attempt.status)).toEqual([
      "failed",
      "failed",
      "failed",
    ]);
    expect(brain.getAssistantBrainResultForTask(task1.id)).toBeNull();
    expect(() => brain.startAssistantBrainAttempt(task1.id, thirdAttemptAt)).toThrow(
      "只有等待重试的活跃任务可以开始下一次尝试",
    );
    expect(() => brain.cancelAssistantBrainTask(task1.id, "user", thirdAttemptAt)).toThrow(
      "已结束的大脑任务不能再取消",
    );
    expect(brain.getAssistantBrainTask(task2.id).status).toBe("queued");

    const kinds = brain
      .listAssistantBrainEvents(dm.id)
      .filter((event) => event.taskId === task1.id)
      .map((event) => event.payload.kind);
    expect(kinds).toEqual([
      "task_queued",
      "task_started",
      "attempt_failed",
      "task_steered",
      "task_started",
      "attempt_failed",
      "task_started",
      "attempt_failed",
      "task_failed",
    ]);

    // Terminal failure frees the slot so the host can advance the queue.
    expect(brain.claimNextAssistantBrainTask(dm.id, thirdAttemptAt)?.task.id).toBe(task2.id);
  });

  it("fails permanently without consuming remaining transient retries, and user cancellation of a retrying task is silent", () => {
    const { dm } = setupAssistant();
    const task1 = brain.enqueueAssistantBrainTask(dm.id, { brief: "Permanent failure" }, t0);
    const task2 = brain.enqueueAssistantBrainTask(dm.id, { brief: "Cancel after retry" }, t0);
    const task3 = brain.enqueueAssistantBrainTask(dm.id, { brief: "Queued tail" }, t0);

    brain.claimNextAssistantBrainTask(dm.id, t0);
    const permanent = brain.failAssistantBrainAttempt(
      task1.id,
      {
        attemptNumber: 1,
        failure: { code: "invalid_request", message: "bad payload", transient: false },
      },
      t0,
    );
    expect(permanent).toMatchObject({
      outcome: "failed",
      nextAttemptAt: null,
      task: { status: "failed", attemptCount: 1, errorCode: "invalid_request" },
    });
    expect(brain.listAssistantBrainAttempts(task1.id)).toHaveLength(1);

    expect(brain.claimNextAssistantBrainTask(dm.id, t0)?.task.id).toBe(task2.id);
    const transient = brain.failAssistantBrainAttempt(
      task2.id,
      {
        attemptNumber: 1,
        failure: { code: "overloaded", transient: true },
      },
      t0,
    );
    expect(transient.outcome).toBe("retrying");
    const cancelled = brain.cancelAssistantBrainTask(
      task2.id,
      "user",
      new Date(t0.getTime() + 100),
    );
    expect(cancelled).toMatchObject({
      status: "cancelled",
      cancelReason: "user",
      errorCode: null,
      errorMessage: null,
      nextAttemptAt: null,
    });
    expect(brain.getAssistantBrainResultForTask(task2.id)).toBeNull();
    expect(brain.getAssistantBrainTask(task3.id).status).toBe("queued");
    expect(brain.claimNextAssistantBrainTask(dm.id, t0)?.task.id).toBe(task3.id);

    const task2Events = brain
      .listAssistantBrainEvents(dm.id)
      .filter((event) => event.taskId === task2.id)
      .map((event) => event.payload.kind);
    expect(task2Events).toEqual([
      "task_queued",
      "task_started",
      "attempt_failed",
      "task_cancelled",
    ]);
    expect(task2Events).not.toContain("task_failed");
  });
});

describe("assistant brain lifecycle and schema constraints", () => {
  it("stops active and queued tasks on assistant removal, keeps history, and resumes the same brain after restore", () => {
    const { project, profile, dm } = setupAssistant();
    const historyTask = brain.enqueueAssistantBrainTask(dm.id, { brief: "Finished history" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    const historyResult = brain.completeAssistantBrainAttempt(
      historyTask.id,
      { attemptNumber: 1, result: { kind: "message", text: "Kept result" } },
      t0,
    ).result;

    const running = brain.enqueueAssistantBrainTask(dm.id, { brief: "Running at removal" }, t0);
    const queued = brain.enqueueAssistantBrainTask(dm.id, { brief: "Queued at removal" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);

    removeProjectMember(project.id, profile.id, ctx);
    expect(chats.getChat(dm.id, ctx).archivedAt).not.toBeNull();
    expect(brain.getAssistantBrainTask(running.id)).toMatchObject({
      status: "cancelled",
      cancelReason: "assistant_removed",
      errorCode: null,
    });
    expect(brain.getAssistantBrainTask(queued.id)).toMatchObject({
      status: "cancelled",
      cancelReason: "assistant_removed",
    });
    expect(brain.getAssistantBrainTask(historyTask.id).status).toBe("completed");
    expect(brain.getAssistantBrainResult(historyResult.id).result).toEqual({
      kind: "message",
      text: "Kept result",
    });
    expect(() => brain.enqueueAssistantBrainTask(dm.id, { brief: "Blocked" })).toThrow(
      "助理 DM 当前不可用或已归档",
    );
    expect(() => brain.claimNextAssistantBrainTask(dm.id)).toThrow("助理 DM 当前不可用或已归档");

    const brainId = brain.getAssistantBrain(dm.id)?.id;
    addProjectMember(project.id, profile.id, ctx);
    expect(chats.getChat(dm.id, ctx).archivedAt ?? null).toBeNull();
    const resumed = brain.enqueueAssistantBrainTask(dm.id, { brief: "After restore" }, t0);
    expect(resumed.brainId).toBe(brainId);
    expect(resumed.sequence).toBe(4);
    expect(brain.listAssistantBrainResults(dm.id).map((item) => item.id)).toEqual([
      historyResult.id,
    ]);
    expect(brain.claimNextAssistantBrainTask(dm.id, t0)?.task.id).toBe(resumed.id);

    const stoppedForArchive = brain.stopAssistantBrainTasksForChats([dm.id], "chat_archived", t0);
    expect(stoppedForArchive).toEqual([resumed.id]);
    expect(brain.getAssistantBrainTask(resumed.id)).toMatchObject({
      status: "cancelled",
      cancelReason: "chat_archived",
    });
  });

  it("enforces brain/task/result CHECK and unique invariants in SQLite", () => {
    const { dm } = setupAssistant();
    const task1 = brain.enqueueAssistantBrainTask(dm.id, { brief: "Constraint first" }, t0);
    const task2 = brain.enqueueAssistantBrainTask(dm.id, { brief: "Constraint second" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    brain.failAssistantBrainAttempt(
      task1.id,
      { attemptNumber: 1, failure: { code: "stop", transient: false } },
      t0,
    );
    brain.claimNextAssistantBrainTask(dm.id, t0);
    const result = brain.completeAssistantBrainAttempt(
      task2.id,
      { attemptNumber: 1, result: { kind: "message", text: "Valid" } },
      t0,
    ).result;

    const brainId = brain.getAssistantBrain(dm.id)!.id;

    expect(() =>
      sqlite
        .prepare(
          "INSERT INTO assistant_brain(id, assistant_chat_id, project_id, agent_profile_id, created_at) VALUES (?,?,?,?,?)",
        )
        .run(
          newId(ID_PREFIXES.assistantBrain),
          dm.id,
          brain.getAssistantBrain(dm.id)!.projectId,
          brain.getAssistantBrain(dm.id)!.agentProfileId,
          t0.getTime(),
        ),
    ).toThrow(/UNIQUE constraint failed: assistant_brain\.assistant_chat_id/);

    // Two queued tasks cannot both be moved to an active state in the same brain.
    const queuedA = brain.enqueueAssistantBrainTask(dm.id, { brief: "Concurrent A" }, t0);
    const queuedB = brain.enqueueAssistantBrainTask(dm.id, { brief: "Concurrent B" }, t0);
    expect(() =>
      sqlite
        .prepare(
          `UPDATE assistant_brain_task
           SET status = 'running', attempt_count = 1, started_at = ?, finished_at = null,
               next_attempt_at = null, error_code = null, error_message = null, cancel_reason = null
           WHERE id IN (?, ?)`,
        )
        .run(t0.getTime(), queuedA.id, queuedB.id),
    ).toThrow(/UNIQUE constraint failed: assistant_brain_task\.brain_id/);

    expect(() =>
      sqlite
        .prepare("UPDATE assistant_brain_task SET status = 'completed' WHERE id = ?")
        .run(queuedA.id),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      sqlite
        .prepare("UPDATE assistant_brain_task SET output_tokens = -1 WHERE id = ?")
        .run(queuedA.id),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      sqlite.prepare("UPDATE assistant_brain_task SET context = '{}' WHERE id = ?").run(queuedA.id),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      sqlite
        .prepare("UPDATE assistant_brain_task SET cancel_reason = 'whatever' WHERE id = ?")
        .run(queuedA.id),
    ).toThrow(/CHECK constraint failed/);

    expect(() =>
      sqlite
        .prepare("UPDATE assistant_brain_result SET delivery_status = 'delivered' WHERE id = ?")
        .run(result.id),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      sqlite
        .prepare("UPDATE assistant_brain_result SET kind = 'question' WHERE id = ?")
        .run(result.id),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      sqlite
        .prepare(
          `INSERT INTO assistant_brain_result
             (id, brain_id, task_id, attempt_id, sequence, kind, content, delivery_status, created_at)
           SELECT ?, brain_id, task_id, attempt_id, sequence + 100, kind, content, 'pending', created_at
           FROM assistant_brain_result WHERE id = ?`,
        )
        .run(newId(ID_PREFIXES.assistantBrainResult), result.id),
    ).toThrow(/UNIQUE constraint failed: assistant_brain_result\.task_id/);

    // Deleting the brain tears down every child aggregate row via foreign-key cascades.
    const attemptIds = (
      sqlite
        .prepare(
          "SELECT id FROM assistant_brain_attempt WHERE task_id IN (SELECT id FROM assistant_brain_task WHERE brain_id = ?)",
        )
        .all(brainId) as { id: string }[]
    ).map((row) => row.id);
    expect(attemptIds.length).toBeGreaterThan(0);
    sqlite.prepare("DELETE FROM assistant_brain WHERE id = ?").run(brainId);
    const countByBrain = (table: string) =>
      (
        sqlite
          .prepare(`SELECT count(*) AS count FROM ${table} WHERE brain_id = ?`)
          .get(brainId) as { count: number }
      ).count;
    expect(
      (
        sqlite
          .prepare("SELECT count(*) AS count FROM assistant_brain WHERE id = ?")
          .get(brainId) as { count: number }
      ).count,
    ).toBe(0);
    expect(countByBrain("assistant_brain_task")).toBe(0);
    expect(countByBrain("assistant_brain_result")).toBe(0);
    expect(countByBrain("assistant_brain_event")).toBe(0);
    expect(
      (
        sqlite
          .prepare(
            `SELECT count(*) AS count FROM assistant_brain_attempt WHERE id IN (${attemptIds.map(() => "?").join(",")})`,
          )
          .get(...attemptIds) as { count: number }
      ).count,
    ).toBe(0);
    expect(brainId).toBeTruthy();
  });
});
