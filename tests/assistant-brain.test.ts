import { afterAll, describe, expect, it, vi } from "vite-plus/test";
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

function setupAssistant(profileInput: Record<string, string | null> = {}) {
  fixtureCounter += 1;
  const project = createProject({ name: `Brain project ${fixtureCounter}` }, ctx);
  const {
    model = "foreground-model",
    effort = "medium",
    brainModel = "brain-model",
    brainEffort = "high",
    ...rest
  } = profileInput;
  const profile = createAgentProfile(
    {
      name: `Brain assistant ${fixtureCounter}`,
      purpose: "assistant",
      ...(model === null ? {} : { model }),
      ...(effort === null ? {} : { effort }),
      ...(brainModel === null ? {} : { brainModel }),
      ...(brainEffort === null ? {} : { brainEffort }),
      ...rest,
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

let fixtureMessageCounter = 0;

function insertFixtureMessage(
  chatId: string,
  senderKind: "human" | "agent",
  senderId: string,
  body: string,
  at = t0,
): string {
  fixtureMessageCounter += 1;
  const id = newId(ID_PREFIXES.message);
  sqlite
    .prepare(
      `INSERT INTO message(id, chat_id, sender_kind, sender_id, body, created_at)
       VALUES (?,?,?,?,?,?)`,
    )
    .run(
      id,
      chatId,
      senderKind,
      senderId,
      `${body} ${fixtureMessageCounter}`,
      Math.floor(at.getTime() / 1000),
    );
  return id;
}

function humanSourceMessage(chatId: string, at = t0): string {
  return insertFixtureMessage(chatId, "human", ctx.userId, "Human source", at);
}

function publicResultMessage(chatId: string): string {
  const { agent_profile_id } = sqlite
    .prepare("SELECT agent_profile_id FROM assistant_brain WHERE assistant_chat_id=?")
    .get(chatId) as { agent_profile_id: string };
  return insertFixtureMessage(chatId, "agent", agent_profile_id, "Presented result", t0);
}

function presentQuestionForAnswer(chatId: string, resultId: string, at = t0): string {
  const presentedId = insertFixtureMessage(
    chatId,
    "agent",
    (
      sqlite
        .prepare("SELECT agent_profile_id FROM assistant_brain WHERE assistant_chat_id=?")
        .get(chatId) as { agent_profile_id: string }
    ).agent_profile_id,
    "Presented question",
    at,
  );
  sqlite
    .prepare(
      `UPDATE assistant_brain_result
       SET delivery_status = 'delivered', delivered_at = ?, delivered_message_id = ?
       WHERE id = ?`,
    )
    .run(at.getTime(), presentedId, resultId);
  return insertFixtureMessage(
    chatId,
    "human",
    ctx.userId,
    "Human question answer",
    new Date(at.getTime() + 1_000),
  );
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
        consumedSteerSequence: 0,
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

    const delivered = brain.claimAssistantBrainResultForDelivery(
      completed.result.id,
      new Date(t0.getTime() + 2_000),
      publicResultMessage(dm.id),
    );
    expect(delivered.claimed).toBe(true);
    expect(delivered.result.deliveryStatus).toBe("delivered");
    const duplicateDelivery = brain.claimAssistantBrainResultForDelivery(completed.result.id);
    expect(duplicateDelivery.claimed).toBe(false);
    expect(duplicateDelivery.result.deliveryStatus).toBe("delivered");
    expect(() => brain.markAssistantBrainResultDelivered(completed.result.id)).toThrow(
      "大脑结果已被其他投递方领取",
    );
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
        consumedSteerSequence: 0,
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
    const answerSourceId = presentQuestionForAnswer(dm.id, question.result.id, t0);
    const presentedCount = messageCount();
    const continuation = brain.enqueueAssistantBrainTask(
      dm.id,
      {
        brief: "Use staging",
        replyToResultId: question.result.id,
      },
      new Date(t0.getTime() + 1_000),
      { sourceMessageId: answerSourceId },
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
        { sourceMessageId: answerSourceId },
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
        consumedSteerSequence: 0,
        result: { kind: "message", text: "Staging selected" },
      },
      new Date(t0.getTime() + 4_000),
    );
    expect(answer.result.sequence).toBe(2);
    expect(messageCount()).toBe(presentedCount);

    // Message results are not clarification questions and cannot be answered by task linking.
    expect(() =>
      brain.enqueueAssistantBrainTask(
        dm.id,
        {
          brief: "Impossible reply",
          replyToResultId: answer.result.id,
        },
        t0,
        { sourceMessageId: answerSourceId },
      ),
    ).toThrow("只能回答本大脑中尚未回答的澄清问题");
    expect(brain.listAssistantBrainTasks(dm.id)).toHaveLength(2);

    // A pending result can be superseded atomically and then cannot be delivered/acknowledged.
    const pending = brain.enqueueAssistantBrainTask(dm.id, { brief: "Stale answer" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    const stale = brain.completeAssistantBrainAttempt(
      pending.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        result: { kind: "message", text: "Old answer" },
      },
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
    expect(messageCount()).toBe(presentedCount);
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
        consumedSteerSequence: 0,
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
        consumedSteerSequence: 1,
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
        consumedSteerSequence: 1,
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
        consumedSteerSequence: 0,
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
        consumedSteerSequence: 0,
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
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        result: { kind: "message", text: "Kept result" },
      },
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
      { attemptNumber: 1, consumedSteerSequence: 0, failure: { code: "stop", transient: false } },
      t0,
    );
    brain.claimNextAssistantBrainTask(dm.id, t0);
    const result = brain.completeAssistantBrainAttempt(
      task2.id,
      { attemptNumber: 1, consumedSteerSequence: 0, result: { kind: "message", text: "Valid" } },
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
    ).toThrow(/CHECK constraint failed|assistant_brain_task_status_transition_invalid/);
    expect(() =>
      sqlite
        .prepare("UPDATE assistant_brain_task SET output_tokens = -1 WHERE id = ?")
        .run(queuedA.id),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      sqlite.prepare("UPDATE assistant_brain_task SET context = '{}' WHERE id = ?").run(queuedA.id),
    ).toThrow(/CHECK constraint failed|assistant_brain_task_identity_immutable/);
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

describe("assistant brain review regressions", () => {
  it("rolls back its own writes when a core write fails inside an outer committed transaction", () => {
    const { dm } = setupAssistant();
    const brainsBefore = countRows("assistant_brain");
    const tasksBefore = countRows("assistant_brain_task");
    const resultsBefore = countRows("assistant_brain_result");
    const eventsBefore = countRows("assistant_brain_event");
    const rollbackSource = humanSourceMessage(dm.id);
    expect(() =>
      sqlite
        .transaction(() => {
          expect(() =>
            brain.enqueueAssistantBrainTask(
              dm.id,
              {
                brief: "Invalid reply",
                replyToResultId: newId(ID_PREFIXES.assistantBrainResult),
              },
              t0,
              { sourceMessageId: rollbackSource },
            ),
          ).toThrow("只能回答本大脑中尚未回答的澄清问题");
        })
        .immediate(),
    ).not.toThrow();
    expect(brain.getAssistantBrain(dm.id)).toBeNull();
    expect(countRows("assistant_brain")).toBe(brainsBefore);
    expect(countRows("assistant_brain_task")).toBe(tasksBefore);
    expect(countRows("assistant_brain_result")).toBe(resultsBefore);
    expect(countRows("assistant_brain_event")).toBe(eventsBefore);

    const valid = brain.enqueueAssistantBrainTask(dm.id, { brief: "Valid task" }, t0);
    const eventsAfterValid = countRows("assistant_brain_event");
    sqlite
      .transaction(() => {
        expect(() =>
          brain.enqueueAssistantBrainTask(
            dm.id,
            {
              brief: "Invalid reply with existing brain",
              replyToResultId: newId(ID_PREFIXES.assistantBrainResult),
            },
            t0,
            { sourceMessageId: rollbackSource },
          ),
        ).toThrow("只能回答本大脑中尚未回答的澄清问题");
      })
      .immediate();
    expect(brain.listAssistantBrainTasks(dm.id).map((task) => task.id)).toEqual([valid.id]);
    expect(countRows("assistant_brain_event")).toBe(eventsAfterValid);
  });

  it("atomically claims a pending result once and validates the current DM at claim time", () => {
    const { dm } = setupAssistant();
    const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "Deliver once" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    const result = brain.completeAssistantBrainAttempt(
      task.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        result: { kind: "message", text: "Only one delivery" },
      },
      t0,
    ).result;
    expect(brain.listPendingAssistantBrainResults(dm.id).map((item) => item.id)).toContain(
      result.id,
    );

    const first = brain.claimAssistantBrainResultForDelivery(
      result.id,
      t0,
      publicResultMessage(dm.id),
    );
    expect(first.claimed).toBe(true);
    expect(first.result.deliveryStatus).toBe("delivered");
    const deliveredEvents = () =>
      brain
        .listAssistantBrainEvents(dm.id)
        .filter((event) => event.payload.kind === "result_delivered").length;
    expect(deliveredEvents()).toBe(1);

    const second = brain.claimAssistantBrainResultForDelivery(result.id, t0);
    expect(second.claimed).toBe(false);
    expect(second.result.deliveryStatus).toBe("delivered");
    expect(deliveredEvents()).toBe(1);
    expect(() => brain.markAssistantBrainResultDelivered(result.id, t0)).toThrow(
      "大脑结果已被其他投递方领取",
    );
    expect(deliveredEvents()).toBe(1);

    const acknowledged = brain.acknowledgeAssistantBrainResult(result.id, t0);
    expect(acknowledged.deliveryStatus).toBe("acknowledged");
    const afterAck = brain.claimAssistantBrainResultForDelivery(result.id, t0);
    expect(afterAck.claimed).toBe(false);
    expect(afterAck.result.deliveryStatus).toBe("acknowledged");

    const staleTask = brain.enqueueAssistantBrainTask(dm.id, { brief: "DM archived later" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    const staleResult = brain.completeAssistantBrainAttempt(
      staleTask.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        result: { kind: "message", text: "Must not deliver after archive" },
      },
      t0,
    ).result;
    expect(brain.listPendingAssistantBrainResults(dm.id).map((item) => item.id)).toContain(
      staleResult.id,
    );
    sqlite.prepare("UPDATE chat SET archived_at = ? WHERE id = ?").run(t0.getTime(), dm.id);
    expect(() => brain.claimAssistantBrainResultForDelivery(staleResult.id, t0)).toThrow(
      "助理 DM 当前不可用或已归档",
    );
    expect(deliveredEvents()).toBe(1);
    expect(
      (
        sqlite
          .prepare("SELECT delivery_status FROM assistant_brain_result WHERE id = ?")
          .get(staleResult.id) as { delivery_status: string }
      ).delivery_status,
    ).toBe("pending");
  });

  it("reserves question answers until consumption and releases placeholders on cancel or final failure", () => {
    const { dm } = setupAssistant();
    const askQuestion = (brief: string, at: Date) => {
      const task = brain.enqueueAssistantBrainTask(dm.id, { brief }, at);
      brain.claimNextAssistantBrainTask(dm.id, at);
      return brain.completeAssistantBrainAttempt(
        task.id,
        {
          attemptNumber: 1,
          consumedSteerSequence: 0,
          result: { kind: "question", text: `${brief}?` },
        },
        at,
      ).result;
    };

    const q1 = askQuestion("First question", t0);
    const q1Source = presentQuestionForAnswer(dm.id, q1.id, t0);
    const cancelledContinuation = brain.enqueueAssistantBrainTask(
      dm.id,
      { brief: "Answer cancelled before start", replyToResultId: q1.id },
      t0,
      { sourceMessageId: q1Source },
    );
    expect(brain.getAssistantBrainResult(q1.id).answeredByTaskId).toBe(cancelledContinuation.id);
    expect(brain.listPendingAssistantBrainResults(dm.id).map((item) => item.id)).not.toContain(
      q1.id,
    );
    expect(() =>
      brain.enqueueAssistantBrainTask(
        dm.id,
        {
          brief: "Duplicate while queued",
          replyToResultId: q1.id,
        },
        t0,
        { sourceMessageId: q1Source },
      ),
    ).toThrow("只能回答本大脑中尚未回答的澄清问题");
    brain.cancelAssistantBrainTask(cancelledContinuation.id, "user", t0);
    expect(brain.getAssistantBrainResult(q1.id).answeredByTaskId).toBeNull();
    expect(brain.getAssistantBrainResult(q1.id).deliveryStatus).toBe("delivered");

    const consumedContinuation = brain.enqueueAssistantBrainTask(
      dm.id,
      { brief: "Answer and complete", replyToResultId: q1.id },
      t0,
      { sourceMessageId: q1Source },
    );
    brain.claimNextAssistantBrainTask(dm.id, t0);
    brain.completeAssistantBrainAttempt(
      consumedContinuation.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        result: { kind: "message", text: "Answered" },
      },
      t0,
    );
    expect(brain.getAssistantBrainResult(q1.id).answeredByTaskId).toBe(consumedContinuation.id);
    expect(brain.listPendingAssistantBrainResults(dm.id).map((item) => item.id)).not.toContain(
      q1.id,
    );
    expect(() =>
      brain.enqueueAssistantBrainTask(
        dm.id,
        {
          brief: "Duplicate after completion",
          replyToResultId: q1.id,
        },
        t0,
        { sourceMessageId: q1Source },
      ),
    ).toThrow("只能回答本大脑中尚未回答的澄清问题");

    const q2 = askQuestion("Superseded question", t0);
    const q2Source = humanSourceMessage(dm.id, t0);
    brain.supersedeAssistantBrainResult(q2.id, "context changed", t0);
    expect(() =>
      brain.enqueueAssistantBrainTask(
        dm.id,
        {
          brief: "Answer superseded",
          replyToResultId: q2.id,
        },
        t0,
        { sourceMessageId: q2Source },
      ),
    ).toThrow("只能回答本大脑中尚未回答的澄清问题");

    const q3 = askQuestion("Retrying question", t0);
    const q3Source = presentQuestionForAnswer(dm.id, q3.id, t0);
    const retryingContinuation = brain.enqueueAssistantBrainTask(
      dm.id,
      { brief: "Retry then fail", replyToResultId: q3.id },
      t0,
      { sourceMessageId: q3Source },
    );
    brain.claimNextAssistantBrainTask(dm.id, t0);
    brain.failAssistantBrainAttempt(
      retryingContinuation.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        failure: { code: "overloaded", transient: true },
      },
      t0,
    );
    expect(brain.getAssistantBrainResult(q3.id).answeredByTaskId).toBe(retryingContinuation.id);
    expect(brain.listPendingAssistantBrainResults(dm.id).map((item) => item.id)).not.toContain(
      q3.id,
    );
    expect(() =>
      brain.enqueueAssistantBrainTask(
        dm.id,
        {
          brief: "Duplicate while retrying",
          replyToResultId: q3.id,
        },
        t0,
        { sourceMessageId: q3Source },
      ),
    ).toThrow("只能回答本大脑中尚未回答的澄清问题");
    const retryAt = new Date(t0.getTime() + ASSISTANT_BRAIN_RETRY_DELAYS_MS[0]);
    brain.startAssistantBrainAttempt(retryingContinuation.id, retryAt);
    brain.failAssistantBrainAttempt(
      retryingContinuation.id,
      {
        attemptNumber: 2,
        consumedSteerSequence: 0,
        failure: { code: "invalid_request", transient: false },
      },
      retryAt,
    );
    expect(brain.getAssistantBrainResult(q3.id).answeredByTaskId).toBeNull();
    expect(brain.getAssistantBrainResult(q3.id).deliveryStatus).toBe("delivered");
    expect(brain.listPendingAssistantBrainResults(dm.id).map((item) => item.id)).not.toContain(
      q3.id,
    );
    const q3RetrySource = humanSourceMessage(dm.id, retryAt);
    const reanswer = brain.enqueueAssistantBrainTask(
      dm.id,
      { brief: "Answer after final failure", replyToResultId: q3.id },
      retryAt,
      { sourceMessageId: q3RetrySource },
    );
    expect(brain.getAssistantBrainResult(q3.id).answeredByTaskId).toBe(reanswer.id);
    brain.cancelAssistantBrainTask(reanswer.id, "user", retryAt);

    const q4 = askQuestion("Cancel running question", t0);
    const q4Source = presentQuestionForAnswer(dm.id, q4.id, t0);
    const runningContinuation = brain.enqueueAssistantBrainTask(
      dm.id,
      { brief: "Cancel while running", replyToResultId: q4.id },
      t0,
      { sourceMessageId: q4Source },
    );
    brain.claimNextAssistantBrainTask(dm.id, t0);
    brain.cancelAssistantBrainTask(runningContinuation.id, "user", t0);
    expect(brain.getAssistantBrainResult(q4.id).answeredByTaskId).toBeNull();
    expect(brain.getAssistantBrainResult(q4.id).deliveryStatus).toBe("delivered");
    expect(brain.listPendingAssistantBrainResults(dm.id).map((item) => item.id)).not.toContain(
      q4.id,
    );
  });

  it("rejects stale completion and failure after newer steer and audits consumed watermarks", () => {
    const { dm } = setupAssistant();
    const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "Steer ordering" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    brain.appendAssistantBrainSteer(task.id, "Newer instruction", t0);
    expect(() =>
      brain.completeAssistantBrainAttempt(
        task.id,
        {
          attemptNumber: 1,
          consumedSteerSequence: 0,
          result: { kind: "message", text: "Old result" },
        },
        t0,
      ),
    ).toThrow("尚未消费最新 steer 输入");
    expect(brain.getAssistantBrainTask(task.id).status).toBe("running");
    expect(brain.listAssistantBrainAttempts(task.id)[0]?.status).toBe("running");
    expect(brain.getAssistantBrainResultForTask(task.id)).toBeNull();
    const completed = brain.completeAssistantBrainAttempt(
      task.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 1,
        result: { kind: "message", text: "Fresh result" },
      },
      t0,
    );
    expect(completed.attempt.consumedSteerSequence).toBe(1);
    expect(completed.result.consumedSteerSequence).toBe(1);

    const task2 = brain.enqueueAssistantBrainTask(dm.id, { brief: "Steer failure ordering" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    brain.appendAssistantBrainSteer(task2.id, "Consume before failure", t0);
    expect(() =>
      brain.failAssistantBrainAttempt(
        task2.id,
        {
          attemptNumber: 1,
          consumedSteerSequence: 0,
          failure: { code: "overloaded", transient: true },
        },
        t0,
      ),
    ).toThrow("尚未消费最新 steer 输入");
    expect(brain.getAssistantBrainTask(task2.id).status).toBe("running");
    const failed = brain.failAssistantBrainAttempt(
      task2.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 1,
        failure: { code: "overloaded", transient: true },
      },
      t0,
    );
    expect(failed.attempt.consumedSteerSequence).toBe(1);
    brain.cancelAssistantBrainTask(task2.id, "user", t0);

    const task3 = brain.enqueueAssistantBrainTask(dm.id, { brief: "Future watermark" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    expect(() =>
      brain.completeAssistantBrainAttempt(
        task3.id,
        {
          attemptNumber: 1,
          consumedSteerSequence: 1,
          result: { kind: "message", text: "Impossible watermark" },
        },
        t0,
      ),
    ).toThrow("尚未消费最新 steer 输入");
  });

  it("requires complete host-resolved model/effort on first claim and reuses the snapshot on retry", () => {
    const zero = setupAssistant({ model: null, effort: null, brainModel: null, brainEffort: null });
    const zeroTask = brain.enqueueAssistantBrainTask(zero.dm.id, { brief: "Zero config" }, t0);
    expect(zeroTask).toMatchObject({ model: null, effort: null });
    expect(() => brain.claimNextAssistantBrainTask(zero.dm.id, t0)).toThrow(
      "缺少完整的 model/effort 快照",
    );
    expect(brain.getAssistantBrainTask(zeroTask.id)).toMatchObject({
      status: "queued",
      attemptCount: 0,
    });
    expect(brain.listAssistantBrainAttempts(zeroTask.id)).toEqual([]);
    expect(() =>
      brain.claimNextAssistantBrainTask(zero.dm.id, t0, {
        model: "host-default-model",
        effort: "   ",
      }),
    ).toThrow();
    expect(brain.getAssistantBrainTask(zeroTask.id).status).toBe("queued");

    const zeroClaim = brain.claimNextAssistantBrainTask(zero.dm.id, t0, {
      model: "host-default-model",
      effort: "host-default-effort",
    });
    expect(zeroClaim?.task).toMatchObject({
      model: "host-default-model",
      effort: "host-default-effort",
    });
    expect(zeroClaim?.attempt).toMatchObject({
      model: "host-default-model",
      effort: "host-default-effort",
    });
    const retryScheduled = brain.failAssistantBrainAttempt(
      zeroTask.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        failure: { code: "overloaded", transient: true },
      },
      t0,
    );
    expect(retryScheduled.attempt).toMatchObject({
      model: "host-default-model",
      effort: "host-default-effort",
    });
    const retried = brain.startAssistantBrainAttempt(
      zeroTask.id,
      new Date(t0.getTime() + ASSISTANT_BRAIN_RETRY_DELAYS_MS[0]),
    );
    expect(retried.task).toMatchObject({
      model: "host-default-model",
      effort: "host-default-effort",
    });
    expect(retried.attempt).toMatchObject({
      model: "host-default-model",
      effort: "host-default-effort",
    });
    const zeroCompleted = brain.completeAssistantBrainAttempt(
      zeroTask.id,
      {
        attemptNumber: 2,
        consumedSteerSequence: 0,
        result: { kind: "message", text: "Snapshot reused" },
      },
      new Date(t0.getTime() + ASSISTANT_BRAIN_RETRY_DELAYS_MS[0]),
    );
    expect(zeroCompleted.result).toMatchObject({
      consumedSteerSequence: 0,
      result: { kind: "message", text: "Snapshot reused" },
    });

    const unprovided = setupAssistant({
      model: null,
      effort: null,
      brainModel: null,
      brainEffort: null,
    });
    const unprovidedTask = brain.enqueueAssistantBrainTask(
      unprovided.dm.id,
      { brief: "No host resolution" },
      t0,
    );
    expect(() => brain.claimNextAssistantBrainTask(unprovided.dm.id, t0)).toThrow(
      "缺少完整的 model/effort 快照",
    );
    expect(brain.getAssistantBrainTask(unprovidedTask.id)).toMatchObject({
      status: "queued",
      attemptCount: 0,
    });
    expect(brain.listAssistantBrainAttempts(unprovidedTask.id)).toEqual([]);
    expect(
      brain
        .listAssistantBrainEvents(unprovided.dm.id)
        .filter((event) => event.payload.kind === "task_started"),
    ).toEqual([]);

    const solo = setupAssistant({
      model: "solo",
      effort: null,
      brainModel: null,
      brainEffort: null,
    });
    const soloTask = brain.enqueueAssistantBrainTask(solo.dm.id, { brief: "Solo model" }, t0);
    expect(soloTask).toMatchObject({ model: "solo", effort: null });
    expect(() => brain.claimNextAssistantBrainTask(solo.dm.id, t0)).toThrow(
      "缺少完整的 model/effort 快照",
    );
    expect(() =>
      brain.claimNextAssistantBrainTask(solo.dm.id, t0, {
        model: "other-model",
        effort: "high",
      }),
    ).toThrow("任务模型快照与宿主解析模型不一致");
    expect(brain.getAssistantBrainTask(soloTask.id)).toMatchObject({
      status: "queued",
      attemptCount: 0,
    });
    expect(brain.listAssistantBrainAttempts(soloTask.id)).toEqual([]);
    const soloClaim = brain.claimNextAssistantBrainTask(solo.dm.id, t0, {
      model: "solo",
      effort: "high",
    });
    expect(soloClaim?.task).toMatchObject({ model: "solo", effort: "high" });
    expect(soloClaim?.attempt).toMatchObject({ model: "solo", effort: "high" });

    const explicit = setupAssistant();
    const explicitTask = brain.enqueueAssistantBrainTask(
      explicit.dm.id,
      { brief: "Explicit pair" },
      t0,
    );
    expect(() =>
      brain.claimNextAssistantBrainTask(explicit.dm.id, t0, {
        model: "other-model",
        effort: "high",
      }),
    ).toThrow("任务模型快照与宿主解析模型不一致");
    expect(() =>
      brain.claimNextAssistantBrainTask(explicit.dm.id, t0, {
        model: "brain-model",
        effort: "low",
      }),
    ).toThrow("任务 effort 快照与宿主解析值不一致");
    expect(brain.getAssistantBrainTask(explicitTask.id)).toMatchObject({
      status: "queued",
      attemptCount: 0,
    });
    expect(brain.listAssistantBrainAttempts(explicitTask.id)).toEqual([]);
    const explicitClaim = brain.claimNextAssistantBrainTask(explicit.dm.id, t0, {
      model: "brain-model",
      effort: "high",
    });
    expect(explicitClaim?.task).toMatchObject({ model: "brain-model", effort: "high" });
    expect(explicitClaim?.attempt).toMatchObject({ model: "brain-model", effort: "high" });

    const explicitOmitted = setupAssistant();
    brain.enqueueAssistantBrainTask(explicitOmitted.dm.id, { brief: "Explicit omitted" }, t0);
    const omittedClaim = brain.claimNextAssistantBrainTask(explicitOmitted.dm.id, t0);
    expect(omittedClaim?.task).toMatchObject({ model: "brain-model", effort: "high" });
    expect(omittedClaim?.attempt).toMatchObject({ model: "brain-model", effort: "high" });
  });

  it("rejects retry start when the persisted task snapshot is incomplete without writing an attempt", () => {
    const { dm } = setupAssistant();
    const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "Retry snapshot" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    brain.failAssistantBrainAttempt(
      task.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        failure: { code: "overloaded", transient: true },
      },
      t0,
    );
    const retryAt = new Date(t0.getTime() + ASSISTANT_BRAIN_RETRY_DELAYS_MS[0]);
    const modelTrigger = (
      sqlite
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'assistant_brain_task_model_snapshot_immutable'",
        )
        .get() as { sql: string }
    ).sql;
    sqlite.exec("DROP TRIGGER assistant_brain_task_model_snapshot_immutable");
    sqlite.pragma("ignore_check_constraints = ON");
    try {
      sqlite.prepare("UPDATE assistant_brain_task SET model = NULL WHERE id = ?").run(task.id);
    } finally {
      sqlite.pragma("ignore_check_constraints = OFF");
      sqlite.exec(modelTrigger);
    }
    expect(() => brain.startAssistantBrainAttempt(task.id, retryAt)).toThrow(
      "缺少完整的 model/effort 快照",
    );
    expect(() => brain.getAssistantBrainTask(task.id)).toThrow(
      "任务模型/effort 快照与尝试记录不一致",
    );
    expect(() => brain.listAssistantBrainAttempts(task.id)).toThrow(
      "任务模型/effort 快照与尝试记录不一致",
    );

    sqlite
      .prepare("UPDATE assistant_brain_task SET model = ? WHERE id = ?")
      .run("brain-model", task.id);
    const retried = brain.startAssistantBrainAttempt(task.id, retryAt);
    expect(retried.attempt).toMatchObject({ model: "brain-model", effort: "high" });
    expect(brain.listAssistantBrainAttempts(task.id)).toHaveLength(2);
  });

  it("enforces result/task/attempt guards, single running attempt, JSON checks and cross-brain event FK", () => {
    const { dm } = setupAssistant();
    const brainRow = brain.getAssistantBrain(dm.id);
    const runningTask = brain.enqueueAssistantBrainTask(dm.id, { brief: "Running guard" }, t0);
    const runningClaim = brain.claimNextAssistantBrainTask(dm.id, t0)!;
    const brainId = runningClaim.task.brainId;
    expect(brainRow).toBeNull();
    const insertResult = (taskId: string, attemptId: string, targetBrainId: string) =>
      sqlite
        .prepare(
          `INSERT INTO assistant_brain_result
             (id, brain_id, task_id, attempt_id, sequence, kind, content, consumed_steer_sequence, delivery_status, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          newId(ID_PREFIXES.assistantBrainResult),
          targetBrainId,
          taskId,
          attemptId,
          1,
          "message",
          '{"kind":"message","text":"bad row"}',
          0,
          "pending",
          t0.getTime(),
        );
    expect(() => insertResult(runningTask.id, runningClaim.attempt.id, brainId)).toThrow(
      /assistant_brain_result_requires_completed_task_succeeded_attempt/,
    );

    expect(() =>
      sqlite
        .prepare(
          `INSERT INTO assistant_brain_attempt
             (id, task_id, attempt_number, status, model, effort, consumed_steer_sequence, started_at)
           VALUES (?,?,?,?,?,?,?,?)`,
        )
        .run(
          newId(ID_PREFIXES.assistantBrainAttempt),
          runningTask.id,
          2,
          "running",
          "brain-model",
          "high",
          0,
          t0.getTime(),
        ),
    ).toThrow(/UNIQUE constraint failed|assistant_brain_attempt/);

    brain.cancelAssistantBrainTask(runningTask.id, "user", t0);

    const completedTask = brain.enqueueAssistantBrainTask(dm.id, { brief: "Completed guard" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    const valid = brain.completeAssistantBrainAttempt(
      completedTask.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        result: { kind: "message", text: "Valid result" },
      },
      t0,
    );
    const updateContent = (content: string) =>
      sqlite
        .prepare("UPDATE assistant_brain_result SET content = ? WHERE id = ?")
        .run(content, valid.result.id);
    for (const content of [
      "{}",
      '{"kind":"message"}',
      '{"taskId":"x"}',
      '{"kind":"bogus","text":"x"}',
      '{"kind":"message","text":""}',
      '{"kind":"message","text":"   "}',
      '{"kind":"message","text":5}',
      '{"kind":"question","text":"mismatch"}',
    ]) {
      expect(() => updateContent(content)).toThrow(/CHECK constraint failed/);
    }

    const completedTask2 = brain.enqueueAssistantBrainTask(dm.id, { brief: "Attempt guard" }, t0);
    const claim2 = brain.claimNextAssistantBrainTask(dm.id, t0)!;
    sqlite
      .prepare(
        `UPDATE assistant_brain_task
         SET status = 'completed', finished_at = ?, next_attempt_at = null,
             error_code = null, error_message = null, cancel_reason = null
         WHERE id = ?`,
      )
      .run(t0.getTime(), completedTask2.id);
    expect(() => insertResult(completedTask2.id, claim2.attempt.id, brainId)).toThrow(
      /assistant_brain_result_requires_completed_task_succeeded_attempt/,
    );

    const insertEvent = (
      sequence: number,
      payload: string,
      targetBrainId = brainId,
      targetTaskId = completedTask.id,
    ) =>
      sqlite
        .prepare(
          `INSERT INTO assistant_brain_event (id, brain_id, task_id, sequence, at, payload)
           VALUES (?,?,?,?,?,?)`,
        )
        .run(
          newId(ID_PREFIXES.assistantBrainEvent),
          targetBrainId,
          targetTaskId,
          sequence,
          t0.getTime(),
          payload,
        );
    for (const payload of [
      "{}",
      JSON.stringify({ taskId: completedTask.id }),
      JSON.stringify({ kind: "bogus", taskId: completedTask.id }),
      JSON.stringify({ kind: "task_started", taskId: completedTask.id }),
      JSON.stringify({ kind: "task_cancelled", taskId: completedTask.id }),
      JSON.stringify({
        kind: "result_delivered",
        taskId: completedTask.id,
        resultId: "",
        resultSequence: 1,
      }),
      JSON.stringify({
        kind: "task_failed",
        taskId: completedTask.id,
        attemptCount: 1,
        errorCode: "x",
        errorMessage: 5,
      }),
    ]) {
      expect(() => insertEvent(90_000, payload)).toThrow(/CHECK constraint failed/);
    }
    expect(() =>
      insertEvent(
        90_001,
        JSON.stringify({
          kind: "task_cancelled",
          taskId: completedTask.id,
          cancelReason: "user",
        }),
      ),
    ).not.toThrow();

    const other = setupAssistant();
    const otherTask = brain.enqueueAssistantBrainTask(other.dm.id, { brief: "Other brain" }, t0);
    expect(() =>
      insertEvent(
        90_002,
        JSON.stringify({
          kind: "task_cancelled",
          taskId: otherTask.id,
          cancelReason: "user",
        }),
        brainId,
        otherTask.id,
      ),
    ).toThrow(/FOREIGN KEY constraint failed/);
  });

  it("skips corrupt rows in list/pending reads, leaves normal events, and reports diagnostics", () => {
    const { dm } = setupAssistant();
    const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "Corrupt row" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    const result = brain.completeAssistantBrainAttempt(
      task.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        result: { kind: "message", text: "Healthy" },
      },
      t0,
    ).result;

    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      sqlite.pragma("ignore_check_constraints = ON");
      try {
        sqlite
          .prepare("UPDATE assistant_brain_result SET content = ? WHERE id = ?")
          .run("{bad json", result.id);
      } finally {
        sqlite.pragma("ignore_check_constraints = OFF");
      }
      expect(brain.listPendingAssistantBrainResults(dm.id)).toEqual([]);
      expect(brain.listAssistantBrainResults(dm.id)).toEqual([]);
      expect(() => brain.getAssistantBrainResult(result.id)).toThrow("大脑结果数据损坏");
      expect(warnings).toHaveBeenCalledWith(expect.stringContaining("[assistant-brain]"));
      warnings.mockClear();

      sqlite.pragma("ignore_check_constraints = ON");
      try {
        sqlite
          .prepare("UPDATE assistant_brain_result SET content = ? WHERE id = ?")
          .run(JSON.stringify({ kind: "bogus", text: "x" }), result.id);
      } finally {
        sqlite.pragma("ignore_check_constraints = OFF");
      }
      expect(brain.listPendingAssistantBrainResults(dm.id)).toEqual([]);
      expect(brain.listAssistantBrainResults(dm.id)).toEqual([]);
      expect(() => brain.getAssistantBrainResult(result.id)).toThrow("大脑结果数据损坏");
      expect(warnings).toHaveBeenCalledWith(expect.stringContaining("[assistant-brain]"));
      warnings.mockClear();

      sqlite.pragma("ignore_check_constraints = ON");
      try {
        sqlite
          .prepare("UPDATE assistant_brain_result SET content = ? WHERE id = ?")
          .run(JSON.stringify({ kind: "message", text: "Healthy again" }), result.id);
      } finally {
        sqlite.pragma("ignore_check_constraints = OFF");
      }
      expect(brain.listPendingAssistantBrainResults(dm.id).map((item) => item.id)).toEqual([
        result.id,
      ]);

      const savedTaskTriggers = sqlite
        .prepare(
          `SELECT name, sql FROM sqlite_master
           WHERE type = 'trigger' AND name IN (
             'assistant_brain_terminal_task_status_immutable',
             'assistant_brain_task_attempt_count_guard'
           )`,
        )
        .all() as { name: string; sql: string }[];
      for (const trigger of savedTaskTriggers) {
        sqlite.exec(`DROP TRIGGER ${trigger.name}`);
      }
      try {
        sqlite
          .prepare("UPDATE assistant_brain_task SET attempt_count = 2 WHERE id = ?")
          .run(task.id);
        expect(brain.listPendingAssistantBrainResults(dm.id)).toEqual([]);
        expect(brain.listAssistantBrainResults(dm.id)).toEqual([]);
        expect(() => brain.getAssistantBrainResult(result.id)).toThrow(
          "大脑结果关联的任务或尝试无效",
        );
        expect(warnings).toHaveBeenCalledWith(expect.stringContaining("[assistant-brain]"));
        warnings.mockClear();
        sqlite
          .prepare("UPDATE assistant_brain_task SET attempt_count = 1 WHERE id = ?")
          .run(task.id);
      } finally {
        for (const trigger of savedTaskTriggers) sqlite.exec(trigger.sql);
      }
      expect(brain.listPendingAssistantBrainResults(dm.id).map((item) => item.id)).toEqual([
        result.id,
      ]);

      const eventsBefore = brain.listAssistantBrainEvents(dm.id);
      const firstEvent = eventsBefore[0]!;
      sqlite.pragma("ignore_check_constraints = ON");
      try {
        sqlite
          .prepare("UPDATE assistant_brain_event SET payload = ? WHERE id = ?")
          .run("{bad json", firstEvent.id);
      } finally {
        sqlite.pragma("ignore_check_constraints = OFF");
      }
      const eventsAfter = brain.listAssistantBrainEvents(dm.id);
      expect(eventsAfter.some((event) => event.id === firstEvent.id)).toBe(false);
      expect(eventsAfter).toHaveLength(eventsBefore.length - 1);
      expect(warnings).toHaveBeenCalledWith(expect.stringContaining("[assistant-brain]"));
    } finally {
      warnings.mockRestore();
    }
  });

  it("cascades brain/task/attempt/steer/result/event when the assistant Chat row is deleted", () => {
    const { dm } = setupAssistant();
    const questionTask = brain.enqueueAssistantBrainTask(dm.id, { brief: "Cascade question" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    const question = brain.completeAssistantBrainAttempt(
      questionTask.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        result: { kind: "question", text: "Cascade?" },
      },
      t0,
    ).result;
    const cascadeSource = presentQuestionForAnswer(dm.id, question.id, t0);
    const continuation = brain.enqueueAssistantBrainTask(
      dm.id,
      { brief: "Cascade answer", replyToResultId: question.id },
      t0,
      { sourceMessageId: cascadeSource },
    );
    brain.claimNextAssistantBrainTask(dm.id, t0);
    brain.appendAssistantBrainSteer(continuation.id, "Cascade steer", t0);
    brain.completeAssistantBrainAttempt(
      continuation.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 1,
        result: { kind: "message", text: "Cascade answer complete" },
      },
      t0,
    );
    brain.enqueueAssistantBrainTask(dm.id, { brief: "Cascade queued" }, t0);

    const brainId = brain.getAssistantBrain(dm.id)!.id;
    const taskIds = (
      sqlite.prepare("SELECT id FROM assistant_brain_task WHERE brain_id = ?").all(brainId) as {
        id: string;
      }[]
    ).map((row) => row.id);
    expect(taskIds.length).toBeGreaterThanOrEqual(3);

    // 大脑只读协作挂在助理 DM 上；物理删除测试先移除协作记录与参与者，再验证大脑级联。
    const brainCollabIds = (
      sqlite
        .prepare("SELECT collab_chat_id AS id FROM collab_participant WHERE entry_chat_id = ?")
        .all(dm.id) as { id: string }[]
    ).map((row) => row.id);
    for (const collabChatId of brainCollabIds) {
      sqlite.prepare("DELETE FROM collab_participant WHERE collab_chat_id = ?").run(collabChatId);
      sqlite.prepare("DELETE FROM chat WHERE id = ?").run(collabChatId);
    }
    sqlite.prepare("DELETE FROM agent_instance WHERE chat_id = ?").run(dm.id);
    sqlite.prepare("DELETE FROM chat_member WHERE chat_id = ?").run(dm.id);
    sqlite.prepare("PRAGMA defer_foreign_keys = ON").run();
    try {
      sqlite
        .transaction(() => {
          sqlite.prepare("DELETE FROM chat WHERE id = ?").run(dm.id);
          sqlite.prepare("DELETE FROM message WHERE chat_id = ?").run(dm.id);
        })
        .immediate();
    } finally {
      sqlite.prepare("PRAGMA defer_foreign_keys = OFF").run();
    }

    expect(
      (
        sqlite
          .prepare("SELECT count(*) AS count FROM assistant_brain WHERE id = ?")
          .get(brainId) as { count: number }
      ).count,
    ).toBe(0);
    for (const table of [
      "assistant_brain_task",
      "assistant_brain_result",
      "assistant_brain_event",
    ]) {
      expect(
        (
          sqlite
            .prepare(`SELECT count(*) AS count FROM ${table} WHERE brain_id = ?`)
            .get(brainId) as { count: number }
        ).count,
      ).toBe(0);
    }
    const placeholders = taskIds.map(() => "?").join(",");
    expect(
      (
        sqlite
          .prepare(
            `SELECT count(*) AS count FROM assistant_brain_attempt WHERE task_id IN (${placeholders})`,
          )
          .get(...taskIds) as { count: number }
      ).count,
    ).toBe(0);
    expect(
      (
        sqlite
          .prepare(
            `SELECT count(*) AS count FROM assistant_brain_steer WHERE task_id IN (${placeholders})`,
          )
          .get(...taskIds) as { count: number }
      ).count,
    ).toBe(0);
  });
});

describe("assistant brain second review regressions", () => {
  it("enforces terminal task/attempt immutability, retry-only attempts, watermarks and single running attempt", () => {
    const { dm } = setupAssistant();
    const completedTask = brain.enqueueAssistantBrainTask(dm.id, { brief: "Completed guard" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    brain.appendAssistantBrainSteer(completedTask.id, "Consume before completion", t0);
    const completed = brain.completeAssistantBrainAttempt(
      completedTask.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 1,
        result: { kind: "message", text: "Completed with steer" },
      },
      t0,
    );

    const failedTask = brain.enqueueAssistantBrainTask(dm.id, { brief: "Failed guard" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    const failed = brain.failAssistantBrainAttempt(
      failedTask.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        failure: { code: "fatal", transient: false },
      },
      t0,
    );

    const cancelledTask = brain.enqueueAssistantBrainTask(dm.id, { brief: "Cancelled guard" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    brain.cancelAssistantBrainTask(cancelledTask.id, "user", t0);
    const cancelledAttempt = brain.listAssistantBrainAttempts(cancelledTask.id)[0]!;

    const terminalTasks = [
      { id: completedTask.id, status: "completed" },
      { id: failedTask.id, status: "failed" },
      { id: cancelledTask.id, status: "cancelled" },
    ] as const;
    for (const terminal of terminalTasks) {
      expect(brain.getAssistantBrainTask(terminal.id).status).toBe(terminal.status);
      for (const nextStatus of ["queued", "running", "retrying"]) {
        expect(() =>
          sqlite
            .prepare("UPDATE assistant_brain_task SET status = ? WHERE id = ?")
            .run(nextStatus, terminal.id),
        ).toThrow(/assistant_brain_terminal_task_status_immutable/);
      }
    }

    const insertAttempt = (taskId: string, attemptNumber: number) =>
      sqlite
        .prepare(
          `INSERT INTO assistant_brain_attempt
             (id, task_id, attempt_number, status, model, effort, consumed_steer_sequence, started_at)
           VALUES (?,?,?,?,?,?,?,?)`,
        )
        .run(
          newId(ID_PREFIXES.assistantBrainAttempt),
          taskId,
          attemptNumber,
          "running",
          "brain-model",
          "high",
          0,
          t0.getTime(),
        );
    for (const terminal of terminalTasks) {
      expect(() => insertAttempt(terminal.id, 2)).toThrow(
        /assistant_brain_attempt_requires_running_current_task/,
      );
    }

    for (const attempt of [completed.attempt, failed.attempt, cancelledAttempt]) {
      expect(() =>
        sqlite
          .prepare(
            "UPDATE assistant_brain_attempt SET status = 'running', finished_at = NULL WHERE id = ?",
          )
          .run(attempt.id),
      ).toThrow(/assistant_brain_terminal_attempt_immutable/);
    }
    for (const mutation of [
      "UPDATE assistant_brain_attempt SET consumed_steer_sequence = 0 WHERE id = ?",
      "UPDATE assistant_brain_attempt SET task_id = ? WHERE id = ?",
      "UPDATE assistant_brain_attempt SET attempt_number = 2 WHERE id = ?",
      "UPDATE assistant_brain_attempt SET output_tokens = 99 WHERE id = ?",
    ]) {
      if (mutation.includes("task_id")) {
        expect(() => sqlite.prepare(mutation).run(failedTask.id, completed.attempt.id)).toThrow(
          /assistant_brain_terminal_attempt_immutable/,
        );
      } else {
        expect(() => sqlite.prepare(mutation).run(completed.attempt.id)).toThrow(
          /assistant_brain_terminal_attempt_immutable/,
        );
      }
    }

    const retryTask = brain.enqueueAssistantBrainTask(dm.id, { brief: "Retry new attempt" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    const retryFailed = brain.failAssistantBrainAttempt(
      retryTask.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        failure: { code: "overloaded", transient: true },
      },
      t0,
    );
    expect(retryFailed.outcome).toBe("retrying");
    const retried = brain.startAssistantBrainAttempt(
      retryTask.id,
      new Date(t0.getTime() + ASSISTANT_BRAIN_RETRY_DELAYS_MS[0]),
    );
    expect(retried.attempt).toMatchObject({
      attemptNumber: 2,
      status: "running",
      model: "brain-model",
      effort: "high",
    });
    const retryAttempts = brain.listAssistantBrainAttempts(retryTask.id);
    expect(retryAttempts.map((attempt) => attempt.status)).toEqual(["failed", "running"]);

    const raceTask = brain.enqueueAssistantBrainTask(dm.id, { brief: "Single running" }, t0);
    brain.cancelAssistantBrainTask(retryTask.id, "user", t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    expect(() =>
      sqlite
        .prepare("UPDATE assistant_brain_task SET attempt_count = 2 WHERE id = ?")
        .run(raceTask.id),
    ).toThrow(/assistant_brain_task_attempt_count_invalid/);
    expect(() => insertAttempt(raceTask.id, 2)).toThrow(
      /assistant_brain_attempt_requires_running_current_task/,
    );

    expect(() =>
      sqlite
        .prepare("UPDATE assistant_brain_result SET consumed_steer_sequence = 0 WHERE id = ?")
        .run(completed.result.id),
    ).toThrow(/assistant_brain_result_requires_completed_task_succeeded_attempt/);
    expect(() =>
      sqlite
        .prepare("UPDATE assistant_brain_result SET sequence = 99 WHERE id = ?")
        .run(completed.result.id),
    ).toThrow(/assistant_brain_result_identity_immutable/);

    const watermarkTask = brain.enqueueAssistantBrainTask(dm.id, { brief: "Watermark insert" }, t0);
    brain.cancelAssistantBrainTask(raceTask.id, "user", t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    const watermarkCompleted = brain.completeAssistantBrainAttempt(
      watermarkTask.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        result: { kind: "message", text: "No steer" },
      },
      t0,
    );
    expect(() =>
      sqlite
        .prepare(
          `INSERT INTO assistant_brain_result
             (id, brain_id, task_id, attempt_id, sequence, kind, content, consumed_steer_sequence, delivery_status, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          newId(ID_PREFIXES.assistantBrainResult),
          watermarkCompleted.result.brainId,
          watermarkTask.id,
          watermarkCompleted.attempt.id,
          999,
          "message",
          '{"kind":"message","text":"Mismatched watermark"}',
          1,
          "pending",
          t0.getTime(),
        ),
    ).toThrow(/assistant_brain_result_requires_completed_task_succeeded_attempt/);
  });

  it("rejects stale supersede while a question continuation holds or consumes its placeholder", () => {
    const { dm } = setupAssistant();
    const askQuestion = (brief: string) => {
      const task = brain.enqueueAssistantBrainTask(dm.id, { brief }, t0);
      brain.claimNextAssistantBrainTask(dm.id, t0);
      return brain.completeAssistantBrainAttempt(
        task.id,
        {
          attemptNumber: 1,
          consumedSteerSequence: 0,
          result: { kind: "question", text: `${brief}?` },
        },
        t0,
      ).result;
    };

    const q1 = askQuestion("Queued continuation");
    expect(brain.getAssistantBrainResult(q1.id)).toMatchObject({
      deliveryStatus: "pending",
      answeredByTaskId: null,
    });
    const q1Source = presentQuestionForAnswer(dm.id, q1.id, t0);
    const queuedContinuation = brain.enqueueAssistantBrainTask(
      dm.id,
      { brief: "Answer queued", replyToResultId: q1.id },
      t0,
      { sourceMessageId: q1Source },
    );
    expect(brain.getAssistantBrainResult(q1.id).answeredByTaskId).toBe(queuedContinuation.id);
    expect(() => brain.supersedeAssistantBrainResult(q1.id, "stale tab", t0)).toThrow(
      "已回答的问题不能标记过期作废",
    );
    expect(brain.getAssistantBrainResult(q1.id)).toMatchObject({
      deliveryStatus: "delivered",
      answeredByTaskId: queuedContinuation.id,
      supersededAt: null,
      supersededReason: null,
    });
    expect(
      brain
        .listAssistantBrainEvents(dm.id)
        .filter(
          (event) => event.payload.kind === "result_superseded" && event.payload.resultId === q1.id,
        ),
    ).toEqual([]);
    brain.cancelAssistantBrainTask(queuedContinuation.id, "user", t0);
    expect(brain.getAssistantBrainResult(q1.id).answeredByTaskId).toBeNull();
    expect(() => brain.supersedeAssistantBrainResult(q1.id, "released", t0)).toThrow(
      "只有待投递结果可以标记过期作废",
    );
    expect(brain.getAssistantBrainResult(q1.id).deliveryStatus).toBe("delivered");

    const q2 = askQuestion("Running continuation");
    const q2Source = presentQuestionForAnswer(dm.id, q2.id, t0);
    const runningContinuation = brain.enqueueAssistantBrainTask(
      dm.id,
      { brief: "Answer running", replyToResultId: q2.id },
      t0,
      { sourceMessageId: q2Source },
    );
    brain.claimNextAssistantBrainTask(dm.id, t0);
    expect(() => brain.supersedeAssistantBrainResult(q2.id, "stale", t0)).toThrow(
      "已回答的问题不能标记过期作废",
    );
    expect(brain.getAssistantBrainResult(q2.id)).toMatchObject({
      deliveryStatus: "delivered",
      answeredByTaskId: runningContinuation.id,
    });
    brain.cancelAssistantBrainTask(runningContinuation.id, "user", t0);
    expect(() => brain.supersedeAssistantBrainResult(q2.id, "cancelled continuation", t0)).toThrow(
      "只有待投递结果可以标记过期作废",
    );
    expect(brain.getAssistantBrainResult(q2.id)).toMatchObject({
      deliveryStatus: "delivered",
      answeredByTaskId: null,
    });

    const q3 = askQuestion("Retrying continuation");
    const q3Source = presentQuestionForAnswer(dm.id, q3.id, t0);
    const retryingContinuation = brain.enqueueAssistantBrainTask(
      dm.id,
      { brief: "Answer after retry", replyToResultId: q3.id },
      t0,
      { sourceMessageId: q3Source },
    );
    brain.claimNextAssistantBrainTask(dm.id, t0);
    brain.failAssistantBrainAttempt(
      retryingContinuation.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        failure: { code: "overloaded", transient: true },
      },
      t0,
    );
    expect(() => brain.supersedeAssistantBrainResult(q3.id, "stale during retry", t0)).toThrow(
      "已回答的问题不能标记过期作废",
    );
    expect(brain.getAssistantBrainResult(q3.id).answeredByTaskId).toBe(retryingContinuation.id);
    const retryAt = new Date(t0.getTime() + ASSISTANT_BRAIN_RETRY_DELAYS_MS[0]);
    brain.startAssistantBrainAttempt(retryingContinuation.id, retryAt);
    brain.failAssistantBrainAttempt(
      retryingContinuation.id,
      {
        attemptNumber: 2,
        consumedSteerSequence: 0,
        failure: { code: "invalid", transient: false },
      },
      retryAt,
    );
    expect(brain.getAssistantBrainResult(q3.id).answeredByTaskId).toBeNull();
    expect(() =>
      brain.supersedeAssistantBrainResult(q3.id, "final failure released", retryAt),
    ).toThrow("只有待投递结果可以标记过期作废");
    expect(brain.getAssistantBrainResult(q3.id)).toMatchObject({
      deliveryStatus: "delivered",
      answeredByTaskId: null,
    });

    const q4 = askQuestion("Consumed continuation");
    const q4Source = presentQuestionForAnswer(dm.id, q4.id, t0);
    const consumedContinuation = brain.enqueueAssistantBrainTask(
      dm.id,
      { brief: "Answer consumed", replyToResultId: q4.id },
      t0,
      { sourceMessageId: q4Source },
    );
    brain.claimNextAssistantBrainTask(dm.id, t0);
    brain.completeAssistantBrainAttempt(
      consumedContinuation.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        result: { kind: "message", text: "Answered" },
      },
      t0,
    );
    expect(brain.getAssistantBrainResult(q4.id)).toMatchObject({
      deliveryStatus: "delivered",
      answeredByTaskId: consumedContinuation.id,
    });
    expect(() => brain.supersedeAssistantBrainResult(q4.id, "too late", t0)).toThrow(
      "已回答的问题不能标记过期作废",
    );
    expect(brain.getAssistantBrainResult(q4.id)).toMatchObject({
      deliveryStatus: "delivered",
      answeredByTaskId: consumedContinuation.id,
    });
  });

  it("enforces strict result JSON keys, duplicates and kind consistency in SQLite", () => {
    const { dm } = setupAssistant();
    const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "Strict result" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    const result = brain.completeAssistantBrainAttempt(
      task.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        result: { kind: "message", text: "Original" },
      },
      t0,
    ).result;
    const updateContent = (content: string) =>
      sqlite
        .prepare("UPDATE assistant_brain_result SET content = ? WHERE id = ?")
        .run(content, result.id);

    for (const content of [
      JSON.stringify({ kind: "message", text: "Extra", extra: 1 }),
      JSON.stringify({ kind: "question", text: "q", extra: 1 }),
      '{"kind":"question","text":"q","kind":"message"}',
      '{"kind":"message","text":"a","text":"b"}',
    ]) {
      expect(() => updateContent(content)).toThrow(/assistant_brain_result_content_keys_invalid/);
    }
    for (const content of [
      "{}",
      '{"kind":"message"}',
      '{"kind":"message","text":""}',
      '{"kind":"message","text":"   "}',
      '{"kind":"bogus","text":"x"}',
      '{"kind":"message","text":5}',
    ]) {
      expect(() => updateContent(content)).toThrow(/CHECK constraint failed/);
    }
    expect(() =>
      sqlite
        .prepare("UPDATE assistant_brain_result SET kind = 'question' WHERE id = ?")
        .run(result.id),
    ).toThrow(/CHECK constraint failed/);

    const task2 = brain.enqueueAssistantBrainTask(dm.id, { brief: "Strict result insert" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    const attempt2 = brain.listAssistantBrainAttempts(task2.id)[0]!;
    expect(() =>
      sqlite
        .prepare(
          `INSERT INTO assistant_brain_result
             (id, brain_id, task_id, attempt_id, sequence, kind, content, consumed_steer_sequence, delivery_status, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          newId(ID_PREFIXES.assistantBrainResult),
          result.brainId,
          task2.id,
          attempt2.id,
          900,
          "message",
          '{"kind":"message","text":"Extra","extra":1}',
          0,
          "pending",
          t0.getTime(),
        ),
    ).toThrow(/assistant_brain_result_content_keys_invalid/);
    expect(brain.getAssistantBrainResult(result.id).result).toEqual({
      kind: "message",
      text: "Original",
    });
  });

  it("enforces strict event payload keys/types and ISO nextAttemptAt in SQLite", () => {
    const { dm } = setupAssistant();
    const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "Strict events" }, t0);
    const brainId = brain.getAssistantBrainTask(task.id).brainId;
    let sequence = 100_000;
    const insertEvent = (payload: string) => {
      sequence += 1;
      return sqlite
        .prepare(
          `INSERT INTO assistant_brain_event (id, brain_id, task_id, sequence, at, payload)
           VALUES (?,?,?,?,?,?)`,
        )
        .run(
          newId(ID_PREFIXES.assistantBrainEvent),
          brainId,
          task.id,
          sequence,
          t0.getTime(),
          payload,
        );
    };
    const resultId = newId(ID_PREFIXES.assistantBrainResult);
    const steerId = newId(ID_PREFIXES.assistantBrainSteer);
    const validPayloads: Record<string, Record<string, unknown>> = {
      task_queued: {
        kind: "task_queued",
        taskId: task.id,
        taskSequence: 1,
        model: "brain-model",
        effort: "high",
      },
      task_started: { kind: "task_started", taskId: task.id, attemptNumber: 1 },
      task_steered: {
        kind: "task_steered",
        taskId: task.id,
        steerId,
        steerSequence: 1,
      },
      attempt_failed: {
        kind: "attempt_failed",
        taskId: task.id,
        attemptNumber: 1,
        errorCode: "overloaded",
        transient: true,
        nextAttemptAt: "2026-12-01T12:00:00.000Z",
      },
      task_completed: {
        kind: "task_completed",
        taskId: task.id,
        attemptNumber: 1,
        resultId,
        resultKind: "message",
        resultSequence: 1,
      },
      task_failed: {
        kind: "task_failed",
        taskId: task.id,
        attemptCount: 1,
        errorCode: "fatal",
        errorMessage: null,
      },
      task_cancelled: { kind: "task_cancelled", taskId: task.id, cancelReason: "user" },
      result_delivered: {
        kind: "result_delivered",
        taskId: task.id,
        resultId,
        resultSequence: 1,
      },
      result_acknowledged: {
        kind: "result_acknowledged",
        taskId: task.id,
        resultId,
        resultSequence: 1,
      },
      result_superseded: {
        kind: "result_superseded",
        taskId: task.id,
        resultId,
        resultSequence: 1,
        reason: "context changed",
      },
    };
    const wrongTypeField: Record<string, [string, unknown]> = {
      task_queued: ["taskSequence", "1"],
      task_started: ["attemptNumber", "1"],
      task_steered: ["steerSequence", "1"],
      attempt_failed: ["transient", "yes"],
      task_completed: ["resultSequence", "1"],
      task_failed: ["attemptCount", "1"],
      task_cancelled: ["cancelReason", 5],
      result_delivered: ["resultSequence", "1"],
      result_acknowledged: ["resultId", 5],
      result_superseded: ["reason", 5],
    };

    for (const [kind, valid] of Object.entries(validPayloads)) {
      expect(() => insertEvent(JSON.stringify(valid))).not.toThrow();
      expect(() => insertEvent(JSON.stringify({ ...valid, extra: 1 }))).toThrow(
        /assistant_brain_event_payload_keys_invalid/,
      );
      const duplicated = `${JSON.stringify(valid).slice(0, -1)},"taskId":"${task.id}"}`;
      expect(() => insertEvent(duplicated)).toThrow(/assistant_brain_event_payload_keys_invalid/);
      const { taskId: _removed, ...missing } = valid;
      expect(() => insertEvent(JSON.stringify(missing))).toThrow(/CHECK constraint failed/);
      const [field, wrongValue] = wrongTypeField[kind]!;
      expect(() => insertEvent(JSON.stringify({ ...valid, [field]: wrongValue }))).toThrow(
        /CHECK constraint failed/,
      );
    }

    const attemptFailedBase = validPayloads.attempt_failed!;
    for (const nextAttemptAt of [
      "oops",
      "2026-12-01 12:00:00.000Z",
      "2026-12-01T12:00:00+08:00",
      "2026-02-30T12:00:00.000Z",
    ]) {
      expect(() => insertEvent(JSON.stringify({ ...attemptFailedBase, nextAttemptAt }))).toThrow(
        /CHECK constraint failed/,
      );
    }
    expect(() =>
      insertEvent(JSON.stringify({ ...attemptFailedBase, nextAttemptAt: null })),
    ).not.toThrow();
  });

  it("validates stored result/event JSON, duplicates, kind, association and watermarks on reads with diagnostics", () => {
    const { dm } = setupAssistant();
    const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "Read validation" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    brain.appendAssistantBrainSteer(task.id, "Consume watermark", t0);
    const result = brain.completeAssistantBrainAttempt(
      task.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 1,
        result: { kind: "message", text: "Healthy" },
      },
      t0,
    ).result;
    const resultTrigger = (
      sqlite
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?")
        .get("assistant_brain_result_content_json_guard_update") as { sql: string }
    ).sql;
    const resultGuardTrigger = (
      sqlite
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?")
        .get("assistant_brain_result_guard_update") as { sql: string }
    ).sql;
    const eventTrigger = (
      sqlite
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?")
        .get("assistant_brain_event_payload_json_guard_update") as { sql: string }
    ).sql;
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      sqlite.exec("DROP TRIGGER assistant_brain_result_content_json_guard_update");
      try {
        sqlite.pragma("ignore_check_constraints = ON");
        try {
          sqlite
            .prepare("UPDATE assistant_brain_result SET content = ? WHERE id = ?")
            .run('{"kind":"question","text":"q","kind":"message"}', result.id);
        } finally {
          sqlite.pragma("ignore_check_constraints = OFF");
        }
      } finally {
        sqlite.exec(resultTrigger);
      }
      expect(brain.listAssistantBrainResults(dm.id)).toEqual([]);
      expect(brain.listPendingAssistantBrainResults(dm.id)).toEqual([]);
      expect(() => brain.getAssistantBrainResult(result.id)).toThrow("大脑结果数据损坏");
      expect(() => brain.getAssistantBrainResultForTask(task.id)).toThrow("大脑结果数据损坏");
      expect(warnings).toHaveBeenCalledWith(expect.stringContaining("[assistant-brain]"));
      warnings.mockClear();
      sqlite
        .prepare("UPDATE assistant_brain_result SET content = ? WHERE id = ?")
        .run(JSON.stringify({ kind: "message", text: "Healthy again" }), result.id);
      expect(brain.listPendingAssistantBrainResults(dm.id).map((item) => item.id)).toEqual([
        result.id,
      ]);

      sqlite.exec("DROP TRIGGER assistant_brain_result_guard_update");
      try {
        sqlite
          .prepare("UPDATE assistant_brain_result SET consumed_steer_sequence = 0 WHERE id = ?")
          .run(result.id);
      } finally {
        sqlite.exec(resultGuardTrigger);
      }
      expect(brain.listAssistantBrainResults(dm.id)).toEqual([]);
      expect(brain.listPendingAssistantBrainResults(dm.id)).toEqual([]);
      expect(() => brain.getAssistantBrainResult(result.id)).toThrow(
        "大脑结果关联的任务或尝试无效",
      );
      expect(() => brain.getAssistantBrainResultForTask(task.id)).toThrow(
        "大脑结果关联的任务或尝试无效",
      );
      expect(warnings).toHaveBeenCalledWith(expect.stringContaining("[assistant-brain]"));
      warnings.mockClear();
      sqlite
        .prepare("UPDATE assistant_brain_result SET consumed_steer_sequence = 1 WHERE id = ?")
        .run(result.id);
      expect(brain.listPendingAssistantBrainResults(dm.id).map((item) => item.id)).toEqual([
        result.id,
      ]);

      const eventsBefore = brain.listAssistantBrainEvents(dm.id);
      const firstEvent = eventsBefore[0]!;
      sqlite.exec("DROP TRIGGER assistant_brain_event_payload_json_guard_update");
      try {
        sqlite.pragma("ignore_check_constraints = ON");
        try {
          const mutated = {
            ...(firstEvent.payload as unknown as Record<string, unknown>),
            taskId: newId(ID_PREFIXES.assistantBrainTask),
          };
          sqlite
            .prepare("UPDATE assistant_brain_event SET payload = ? WHERE id = ?")
            .run(JSON.stringify(mutated), firstEvent.id);
        } finally {
          sqlite.pragma("ignore_check_constraints = OFF");
        }
      } finally {
        sqlite.exec(eventTrigger);
      }
      const eventsAfter = brain.listAssistantBrainEvents(dm.id);
      expect(eventsAfter.some((event) => event.id === firstEvent.id)).toBe(false);
      expect(eventsAfter).toHaveLength(eventsBefore.length - 1);
      expect(warnings).toHaveBeenCalledWith(expect.stringContaining("[assistant-brain]"));
    } finally {
      warnings.mockRestore();
    }
  });

  it("rolls back real post-write brain/task/attempt changes when event insertion fails in an outer transaction", () => {
    const { dm } = setupAssistant();
    const brainBefore = countRows("assistant_brain");
    const taskBefore = countRows("assistant_brain_task");
    const attemptBefore = countRows("assistant_brain_attempt");
    const eventBefore = countRows("assistant_brain_event");
    const triggerName = "test_force_assistant_brain_event_failure";
    const createFailingEventTrigger = () =>
      sqlite.exec(
        `CREATE TRIGGER ${triggerName} BEFORE INSERT ON assistant_brain_event
         BEGIN SELECT RAISE(ABORT, 'forced_event_insert_failure'); END`,
      );
    createFailingEventTrigger();
    try {
      expect(() =>
        sqlite
          .transaction(() => {
            expect(() =>
              brain.enqueueAssistantBrainTask(dm.id, { brief: "Rolled back enqueue" }, t0),
            ).toThrow(/forced_event_insert_failure/);
          })
          .immediate(),
      ).not.toThrow();
    } finally {
      sqlite.exec(`DROP TRIGGER IF EXISTS ${triggerName}`);
    }
    expect(brain.getAssistantBrain(dm.id)).toBeNull();
    expect(countRows("assistant_brain")).toBe(brainBefore);
    expect(countRows("assistant_brain_task")).toBe(taskBefore);
    expect(countRows("assistant_brain_attempt")).toBe(attemptBefore);
    expect(countRows("assistant_brain_event")).toBe(eventBefore);

    const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "Rolled back claim" }, t0);
    const tasksAfterEnqueue = countRows("assistant_brain_task");
    const eventsAfterEnqueue = countRows("assistant_brain_event");
    createFailingEventTrigger();
    try {
      expect(() =>
        sqlite
          .transaction(() => {
            expect(() => brain.claimNextAssistantBrainTask(dm.id, t0)).toThrow(
              /forced_event_insert_failure/,
            );
          })
          .immediate(),
      ).not.toThrow();
    } finally {
      sqlite.exec(`DROP TRIGGER IF EXISTS ${triggerName}`);
    }
    expect(brain.getAssistantBrainTask(task.id)).toMatchObject({
      status: "queued",
      attemptCount: 0,
      startedAt: null,
    });
    expect(brain.listAssistantBrainAttempts(task.id)).toEqual([]);
    expect(countRows("assistant_brain_task")).toBe(tasksAfterEnqueue);
    expect(countRows("assistant_brain_event")).toBe(eventsAfterEnqueue);
  });
});

describe("assistant brain third review regressions", () => {
  const triggerSql = (name: string): string => {
    const row = sqlite
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?")
      .get(name) as { sql: string } | undefined;
    if (!row) throw new Error(`missing trigger ${name}`);
    return row.sql;
  };

  const insertRawAttempt = (
    taskId: string,
    attemptNumber: number,
    overrides: {
      status?: string;
      model?: string | null;
      effort?: string | null;
      consumed?: number;
      finishedAt?: number | null;
      errorCode?: string | null;
    } = {},
  ) =>
    sqlite
      .prepare(
        `INSERT INTO assistant_brain_attempt
           (id, task_id, attempt_number, status, model, effort, consumed_steer_sequence, error_code, finished_at, started_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        newId(ID_PREFIXES.assistantBrainAttempt),
        taskId,
        attemptNumber,
        overrides.status ?? "running",
        overrides.model === undefined ? "brain-model" : overrides.model,
        overrides.effort === undefined ? "high" : overrides.effort,
        overrides.consumed ?? 0,
        overrides.errorCode ?? null,
        overrides.finishedAt ?? null,
        t0.getTime(),
      );

  it("locks task/attempt identity, terminal rows and attempt-count flow transitions", () => {
    const { dm } = setupAssistant();
    const completedTask = brain.enqueueAssistantBrainTask(dm.id, { brief: "Terminal fence" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    brain.completeAssistantBrainAttempt(
      completedTask.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        result: { kind: "message", text: "Done" },
      },
      t0,
    );

    const runningTask = brain.enqueueAssistantBrainTask(dm.id, { brief: "Running identity" }, t0);
    const queuedTask = brain.enqueueAssistantBrainTask(dm.id, { brief: "Queued identity" }, t0);
    const runningClaim = brain.claimNextAssistantBrainTask(dm.id, t0)!;
    expect(runningClaim.task.id).toBe(runningTask.id);

    for (const setClause of [
      "attempt_count = 2",
      "status = 'running'",
      "model = 'model-B'",
      "effort = 'low'",
      "next_attempt_at = 123",
      "error_code = 'fatal'",
      "error_message = 'changed'",
      "cancel_reason = 'user'",
      "started_at = 123",
      "updated_at = 123",
      "finished_at = 123",
    ]) {
      expect(() =>
        sqlite
          .prepare(`UPDATE assistant_brain_task SET ${setClause} WHERE id = ?`)
          .run(completedTask.id),
      ).toThrow(/assistant_brain_terminal_task_status_immutable/);
    }

    for (const setClause of [
      `id = '${newId(ID_PREFIXES.assistantBrainTask)}'`,
      `brain_id = '${newId(ID_PREFIXES.assistantBrain)}'`,
      "sequence = sequence + 1",
      "brief = 'Changed'",
      `context = '{"changed":true}'`,
      "queued_at = queued_at + 1",
    ]) {
      expect(() =>
        sqlite
          .prepare(`UPDATE assistant_brain_task SET ${setClause} WHERE id = ?`)
          .run(queuedTask.id),
      ).toThrow(/assistant_brain_task_identity_immutable/);
    }
    expect(() =>
      sqlite
        .prepare("UPDATE assistant_brain_task SET attempt_count = 1 WHERE id = ?")
        .run(queuedTask.id),
    ).toThrow(/assistant_brain_task_attempt_count_invalid/);
    expect(() =>
      sqlite
        .prepare("UPDATE assistant_brain_task SET attempt_count = 2 WHERE id = ?")
        .run(runningTask.id),
    ).toThrow(/assistant_brain_task_attempt_count_invalid/);

    const runningAttemptId = runningClaim.attempt.id;
    for (const [setClause, params] of [
      ["task_id = ?", [completedTask.id]],
      ["attempt_number = 2", []],
      ["model = 'model-B'", []],
      ["effort = 'low'", []],
      ["started_at = started_at + 1", []],
      [`id = '${newId(ID_PREFIXES.assistantBrainAttempt)}'`, []],
    ] as const) {
      expect(() =>
        sqlite
          .prepare(`UPDATE assistant_brain_attempt SET ${setClause} WHERE id = ?`)
          .run(...params, runningAttemptId),
      ).toThrow(/assistant_brain_attempt_identity_immutable/);
    }
    expect(() =>
      sqlite
        .prepare("UPDATE assistant_brain_attempt SET task_id = ? WHERE id = ?")
        .run(completedTask.id, brain.listAssistantBrainAttempts(completedTask.id)[0]!.id),
    ).toThrow(/assistant_brain_terminal_attempt_immutable/);

    expect(() => insertRawAttempt(completedTask.id, 2)).toThrow(
      /assistant_brain_attempt_requires_running_current_task/,
    );
    expect(() => insertRawAttempt(runningTask.id, 2)).toThrow(
      /assistant_brain_attempt_requires_running_current_task/,
    );
    expect(() => insertRawAttempt(runningTask.id, 1, { model: "model-B" })).toThrow(
      /assistant_brain_attempt_requires_running_current_task/,
    );

    brain.cancelAssistantBrainTask(runningTask.id, "user", t0);
    // 合法 queued→running 首次 claim 仍然可通过，但第一条 attempt 必须匹配快照。
    sqlite
      .prepare(
        `UPDATE assistant_brain_task
         SET status = 'running', attempt_count = 1, started_at = ?,
             finished_at = null, next_attempt_at = null,
             error_code = null, error_message = null, cancel_reason = null
         WHERE id = ?`,
      )
      .run(t0.getTime(), queuedTask.id);
    expect(() => insertRawAttempt(queuedTask.id, 1, { effort: "low" })).toThrow(
      /assistant_brain_attempt_requires_running_current_task/,
    );
    expect(() => insertRawAttempt(queuedTask.id, 1)).not.toThrow();
    brain.cancelAssistantBrainTask(queuedTask.id, "user", t0);

    const retryTask = brain.enqueueAssistantBrainTask(dm.id, { brief: "Retry transition" }, t0);
    const retryClaim = brain.claimNextAssistantBrainTask(dm.id, t0);
    expect(retryClaim?.task.id).toBe(retryTask.id);
    brain.failAssistantBrainAttempt(
      retryTask.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        failure: { code: "overloaded", transient: true },
      },
      t0,
    );
    expect(() => insertRawAttempt(retryTask.id, 2)).toThrow(
      /assistant_brain_attempt_requires_running_current_task/,
    );
    expect(() =>
      sqlite
        .prepare("UPDATE assistant_brain_task SET attempt_count = 2 WHERE id = ?")
        .run(retryTask.id),
    ).toThrow(/assistant_brain_task_attempt_count_invalid/);
    const retried = brain.startAssistantBrainAttempt(
      retryTask.id,
      new Date(t0.getTime() + ASSISTANT_BRAIN_RETRY_DELAYS_MS[0]),
    );
    expect(retried.attempt).toMatchObject({
      attemptNumber: 2,
      model: "brain-model",
      effort: "high",
    });
  });

  it("freezes model/effort snapshots and surfaces corrupted snapshot mismatches through domain APIs", () => {
    const { dm } = setupAssistant();
    const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "Snapshot freeze" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    brain.failAssistantBrainAttempt(
      task.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        failure: { code: "overloaded", transient: true },
      },
      t0,
    );
    expect(() =>
      sqlite.prepare("UPDATE assistant_brain_task SET model = 'model-B' WHERE id = ?").run(task.id),
    ).toThrow(/assistant_brain_task_model_snapshot_immutable/);
    expect(() =>
      sqlite.prepare("UPDATE assistant_brain_task SET effort = 'low' WHERE id = ?").run(task.id),
    ).toThrow(/assistant_brain_task_model_snapshot_immutable/);
    const retried = brain.startAssistantBrainAttempt(
      task.id,
      new Date(t0.getTime() + ASSISTANT_BRAIN_RETRY_DELAYS_MS[0]),
    );
    expect(retried.attempt).toMatchObject({ model: "brain-model", effort: "high" });
    brain.cancelAssistantBrainTask(task.id, "user", t0);

    const modelTrigger = triggerSql("assistant_brain_task_model_snapshot_immutable");
    const retryTask2 = brain.enqueueAssistantBrainTask(
      dm.id,
      { brief: "Corrupt retry snapshot" },
      t0,
    );
    expect(brain.claimNextAssistantBrainTask(dm.id, t0)?.task.id).toBe(retryTask2.id);
    brain.failAssistantBrainAttempt(
      retryTask2.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        failure: { code: "overloaded", transient: true },
      },
      t0,
    );
    sqlite.exec("DROP TRIGGER assistant_brain_task_model_snapshot_immutable");
    try {
      sqlite
        .prepare("UPDATE assistant_brain_task SET model = 'model-B', effort = 'low' WHERE id = ?")
        .run(retryTask2.id);
      expect(() =>
        brain.startAssistantBrainAttempt(
          retryTask2.id,
          new Date(t0.getTime() + ASSISTANT_BRAIN_RETRY_DELAYS_MS[0]),
        ),
      ).toThrow("任务模型/effort 快照与历史尝试不一致");
      sqlite
        .prepare(
          "UPDATE assistant_brain_task SET model = 'brain-model', effort = 'high' WHERE id = ?",
        )
        .run(retryTask2.id);
    } finally {
      sqlite.exec(modelTrigger);
    }
    brain.cancelAssistantBrainTask(retryTask2.id, "user", t0);

    const runningTask = brain.enqueueAssistantBrainTask(
      dm.id,
      { brief: "Corrupt running attempt" },
      t0,
    );
    const runningClaim = brain.claimNextAssistantBrainTask(dm.id, t0)!;
    expect(runningClaim.task.id).toBe(runningTask.id);
    const attemptIdentityTrigger = triggerSql("assistant_brain_attempt_identity_immutable");
    sqlite.exec("DROP TRIGGER assistant_brain_attempt_identity_immutable");
    try {
      sqlite
        .prepare("UPDATE assistant_brain_attempt SET model = 'model-B' WHERE id = ?")
        .run(runningClaim.attempt.id);
      expect(() =>
        brain.completeAssistantBrainAttempt(
          runningTask.id,
          {
            attemptNumber: 1,
            consumedSteerSequence: 0,
            result: { kind: "message", text: "Should not complete" },
          },
          t0,
        ),
      ).toThrow("任务模型/effort 快照与当前尝试不一致");
      expect(() => brain.getAssistantBrainTask(runningTask.id)).toThrow(
        "任务模型/effort 快照与尝试记录不一致",
      );
      expect(() => brain.listAssistantBrainAttempts(runningTask.id)).toThrow(
        "任务模型/effort 快照与尝试记录不一致",
      );
      sqlite
        .prepare("UPDATE assistant_brain_attempt SET model = 'brain-model' WHERE id = ?")
        .run(runningClaim.attempt.id);
    } finally {
      sqlite.exec(attemptIdentityTrigger);
    }
    expect(
      brain.completeAssistantBrainAttempt(
        runningTask.id,
        {
          attemptNumber: 1,
          consumedSteerSequence: 0,
          result: { kind: "message", text: "Recovered" },
        },
        t0,
      ).result.result,
    ).toEqual({ kind: "message", text: "Recovered" });

    const resultTask = brain.enqueueAssistantBrainTask(
      dm.id,
      { brief: "Corrupt result attempt" },
      t0,
    );
    brain.claimNextAssistantBrainTask(dm.id, t0);
    const resultCreated = brain.completeAssistantBrainAttempt(
      resultTask.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        result: { kind: "message", text: "Association check" },
      },
      t0,
    );
    const terminalAttemptTrigger = triggerSql("assistant_brain_terminal_attempt_immutable");
    sqlite.exec("DROP TRIGGER assistant_brain_terminal_attempt_immutable");
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      sqlite
        .prepare("UPDATE assistant_brain_attempt SET model = 'model-B' WHERE id = ?")
        .run(resultCreated.attempt.id);
      expect(() => brain.getAssistantBrainResult(resultCreated.result.id)).toThrow(
        "大脑结果关联的任务或尝试无效",
      );
      expect(() => brain.claimAssistantBrainResultForDelivery(resultCreated.result.id, t0)).toThrow(
        "大脑结果关联的任务或尝试无效",
      );
      expect(brain.listPendingAssistantBrainResults(dm.id).map((item) => item.id)).not.toContain(
        resultCreated.result.id,
      );
      expect(warnings).toHaveBeenCalledWith(expect.stringContaining("[assistant-brain]"));
      sqlite
        .prepare("UPDATE assistant_brain_attempt SET model = 'brain-model' WHERE id = ?")
        .run(resultCreated.attempt.id);
    } finally {
      warnings.mockRestore();
      sqlite.exec(terminalAttemptTrigger);
    }
    expect(brain.getAssistantBrainResult(resultCreated.result.id).id).toBe(resultCreated.result.id);
  });

  it("binds succeeded/result watermarks and rejects stale delivery after bypassed steer", () => {
    const { dm } = setupAssistant();
    const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "Watermark fence" }, t0);
    const claim = brain.claimNextAssistantBrainTask(dm.id, t0)!;
    expect(() =>
      sqlite
        .prepare("UPDATE assistant_brain_attempt SET consumed_steer_sequence = 99 WHERE id = ?")
        .run(claim.attempt.id),
    ).toThrow(/assistant_brain_attempt_consumed_watermark_out_of_range/);
    expect(() =>
      sqlite
        .prepare(
          `UPDATE assistant_brain_attempt
           SET status = 'succeeded', consumed_steer_sequence = 99, finished_at = ?
           WHERE id = ?`,
        )
        .run(t0.getTime(), claim.attempt.id),
    ).toThrow(/assistant_brain_attempt_succeeded_watermark_invalid/);
    expect(brain.listAssistantBrainAttempts(task.id)[0]).toMatchObject({
      status: "running",
      consumedSteerSequence: 0,
    });
    const completed = brain.completeAssistantBrainAttempt(
      task.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        result: { kind: "message", text: "No steer result" },
      },
      t0,
    );
    expect(() =>
      sqlite
        .prepare("UPDATE assistant_brain_result SET consumed_steer_sequence = 99 WHERE id = ?")
        .run(completed.result.id),
    ).toThrow(/assistant_brain_result_requires_completed_task_succeeded_attempt/);
    const insertRawSteer = (taskId: string, sequence: number, body = "steer") =>
      sqlite
        .prepare(
          `INSERT INTO assistant_brain_steer (id, task_id, sequence, body, created_at)
           VALUES (?,?,?,?,?)`,
        )
        .run(newId(ID_PREFIXES.assistantBrainSteer), taskId, sequence, body, t0.getTime());
    expect(() => insertRawSteer(task.id, 1)).toThrow(
      /assistant_brain_steer_requires_active_task_current_sequence/,
    );

    const steerInsertTrigger = triggerSql("assistant_brain_steer_insert_guard");
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    sqlite.exec("DROP TRIGGER assistant_brain_steer_insert_guard");
    try {
      insertRawSteer(task.id, 1);
      expect(() => brain.getAssistantBrainResult(completed.result.id)).toThrow(
        "大脑结果关联的任务或尝试无效",
      );
      expect(() => brain.claimAssistantBrainResultForDelivery(completed.result.id, t0)).toThrow(
        "大脑结果关联的任务或尝试无效",
      );
      expect(brain.listPendingAssistantBrainResults(dm.id)).toEqual([]);
      expect(warnings).toHaveBeenCalledWith(expect.stringContaining("[assistant-brain]"));
      sqlite.prepare("DELETE FROM assistant_brain_steer WHERE task_id = ?").run(task.id);
    } finally {
      warnings.mockRestore();
      sqlite.exec(steerInsertTrigger);
    }

    const questionTask = brain.enqueueAssistantBrainTask(dm.id, { brief: "Steer question" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    brain.appendAssistantBrainSteer(questionTask.id, "First steer", t0);
    const questionDone = brain.completeAssistantBrainAttempt(
      questionTask.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 1,
        result: { kind: "question", text: "With steer?" },
      },
      t0,
    );
    expect(questionDone.result).toMatchObject({
      deliveryStatus: "pending",
      consumedSteerSequence: 1,
    });
    expect(
      brain.supersedeAssistantBrainResult(questionDone.result.id, "stale with steer", t0)
        .deliveryStatus,
    ).toBe("superseded");

    const retryTask = brain.enqueueAssistantBrainTask(dm.id, { brief: "Steer retry fence" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    brain.appendAssistantBrainSteer(retryTask.id, "First", t0);
    expect(() => insertRawSteer(retryTask.id, 3)).toThrow(
      /assistant_brain_steer_requires_active_task_current_sequence/,
    );
    expect(() => insertRawSteer(retryTask.id, 1)).toThrow(
      /assistant_brain_steer_requires_active_task_current_sequence/,
    );
    brain.appendAssistantBrainSteer(retryTask.id, "Second", t0);
    const failed = brain.failAssistantBrainAttempt(
      retryTask.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 2,
        failure: { code: "overloaded", transient: true },
      },
      t0,
    );
    expect(failed.attempt.consumedSteerSequence).toBe(2);
    brain.appendAssistantBrainSteer(retryTask.id, "Third during retry", t0);
    const rawAttempt = sqlite
      .prepare(
        "SELECT consumed_steer_sequence AS consumed FROM assistant_brain_attempt WHERE id = ?",
      )
      .get(failed.attempt.id) as { consumed: number };
    expect(rawAttempt.consumed).toBe(2);
    const retryAt = new Date(t0.getTime() + ASSISTANT_BRAIN_RETRY_DELAYS_MS[0]);
    brain.startAssistantBrainAttempt(retryTask.id, retryAt);
    const retriedCompleted = brain.completeAssistantBrainAttempt(
      retryTask.id,
      {
        attemptNumber: 2,
        consumedSteerSequence: 3,
        result: { kind: "message", text: "Retried with latest steer" },
      },
      retryAt,
    );
    expect(retriedCompleted.result.consumedSteerSequence).toBe(3);
  });

  it("uses strict JSON/date/whitespace parsing across all result/event read paths", () => {
    const { dm } = setupAssistant();
    const task = brain.enqueueAssistantBrainTask(dm.id, { brief: "Strict date fence" }, t0);
    const brainId = brain.getAssistantBrainTask(task.id).brainId;
    let eventSequence = 50_000;
    const insertEvent = (payload: Record<string, unknown>) => {
      eventSequence += 1;
      return sqlite
        .prepare(
          `INSERT INTO assistant_brain_event (id, brain_id, task_id, sequence, at, payload)
           VALUES (?,?,?,?,?,?)`,
        )
        .run(
          newId(ID_PREFIXES.assistantBrainEvent),
          brainId,
          task.id,
          eventSequence,
          t0.getTime(),
          JSON.stringify(payload),
        );
    };
    const attemptFailed = (nextAttemptAt: string | null) => ({
      kind: "attempt_failed",
      taskId: task.id,
      attemptNumber: 1,
      errorCode: "overloaded",
      transient: nextAttemptAt !== null,
      nextAttemptAt,
    });
    for (const invalid of [
      "xxxx-xx-xxTxx:xx:xxZ",
      "2026-99-99T00:00:00Z",
      "2026-12-23T24:00:00Z",
      "2026-12-23T00:00:00.fooZ",
      "2026-02-29T00:00:00Z",
      "2026-12-23T00:00:00+08:00",
      "2026-12-23T00:00:00.12Z",
      "2026-12-23T00:00:00.000+00:00",
    ]) {
      expect(() => insertEvent(attemptFailed(invalid))).toThrow(
        /assistant_brain_event_payload_check|CHECK constraint failed/,
      );
    }
    expect(() => insertEvent(attemptFailed("2026-12-23T00:00:00Z"))).not.toThrow();
    expect(() => insertEvent(attemptFailed("2026-12-23T00:00:00.123Z"))).not.toThrow();

    brain.cancelAssistantBrainTask(task.id, "user", t0);
    const completedTask = brain.enqueueAssistantBrainTask(
      dm.id,
      { brief: "Strict read fence" },
      t0,
    );
    expect(brain.claimNextAssistantBrainTask(dm.id, t0)?.task.id).toBe(completedTask.id);
    const result = brain.completeAssistantBrainAttempt(
      completedTask.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        result: { kind: "message", text: "Strict read" },
      },
      t0,
    ).result;
    const contentGuard = triggerSql("assistant_brain_result_content_json_guard_update");
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    sqlite.exec("DROP TRIGGER assistant_brain_result_content_json_guard_update");
    try {
      sqlite
        .prepare("UPDATE assistant_brain_result SET content = ? WHERE id = ?")
        .run('{"kind":"message","text":"first","text":"last"}', result.id);
      expect(() => brain.claimAssistantBrainResultForDelivery(result.id, t0)).toThrow(
        "大脑结果数据损坏",
      );
      expect(() => brain.getAssistantBrainResult(result.id)).toThrow("大脑结果数据损坏");
      expect(brain.listAssistantBrainResults(dm.id)).toEqual([]);
      expect(warnings).toHaveBeenCalledWith(expect.stringContaining("[assistant-brain]"));
      warnings.mockClear();
      sqlite
        .prepare("UPDATE assistant_brain_result SET content = ? WHERE id = ?")
        .run(JSON.stringify({ kind: "message", text: "Strict read" }), result.id);
    } finally {
      warnings.mockRestore();
      sqlite.exec(contentGuard);
    }
    expect(brain.getAssistantBrainResult(result.id).result).toEqual({
      kind: "message",
      text: "Strict read",
    });

    const questionTask = brain.enqueueAssistantBrainTask(
      dm.id,
      { brief: "Whitespace question" },
      t0,
    );
    brain.claimNextAssistantBrainTask(dm.id, t0);
    const question = brain.completeAssistantBrainAttempt(
      questionTask.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        result: { kind: "question", text: "Real question?" },
      },
      t0,
    ).result;
    expect(() =>
      sqlite
        .prepare("UPDATE assistant_brain_result SET content = ? WHERE id = ?")
        .run(JSON.stringify({ kind: "question", text: "\n\t" }), question.id),
    ).toThrow(/CHECK constraint failed/);
    sqlite.pragma("ignore_check_constraints = ON");
    try {
      sqlite
        .prepare("UPDATE assistant_brain_result SET content = ? WHERE id = ?")
        .run(JSON.stringify({ kind: "question", text: "\n\t" }), question.id);
    } finally {
      sqlite.pragma("ignore_check_constraints = OFF");
    }
    const taskCountBefore = (
      sqlite.prepare("SELECT count(*) AS count FROM assistant_brain_task").get() as {
        count: number;
      }
    ).count;
    const corruptSource = presentQuestionForAnswer(dm.id, question.id, t0);
    expect(() =>
      brain.enqueueAssistantBrainTask(
        dm.id,
        {
          brief: "Should not occupy corrupt question",
          replyToResultId: question.id,
        },
        t0,
        { sourceMessageId: corruptSource },
      ),
    ).toThrow("大脑结果数据损坏");
    expect(
      (
        sqlite.prepare("SELECT count(*) AS count FROM assistant_brain_task").get() as {
          count: number;
        }
      ).count,
    ).toBe(taskCountBefore);
    expect(
      (
        sqlite
          .prepare(
            "SELECT answered_by_task_id AS answered FROM assistant_brain_result WHERE id = ?",
          )
          .get(question.id) as { answered: string | null }
      ).answered,
    ).toBeNull();

    sqlite.pragma("ignore_check_constraints = ON");
    try {
      sqlite
        .prepare("UPDATE assistant_brain_result SET content = ? WHERE id = ?")
        .run(JSON.stringify({ kind: "question", text: "Real question?" }), question.id);
    } finally {
      sqlite.pragma("ignore_check_constraints = OFF");
    }
    expect(() =>
      sqlite
        .prepare("UPDATE assistant_brain_result SET superseded_reason = ? WHERE id = ?")
        .run("\n\t", question.id),
    ).toThrow(/CHECK constraint failed/);

    const steerTask = brain.enqueueAssistantBrainTask(dm.id, { brief: "Whitespace steer" }, t0);
    brain.claimNextAssistantBrainTask(dm.id, t0);
    expect(() =>
      sqlite
        .prepare(
          `INSERT INTO assistant_brain_steer (id, task_id, sequence, body, created_at)
           VALUES (?,?,?,?,?)`,
        )
        .run(newId(ID_PREFIXES.assistantBrainSteer), steerTask.id, 1, "\r\n\t ", t0.getTime()),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      insertEvent({
        kind: "attempt_failed",
        taskId: task.id,
        attemptNumber: 1,
        errorCode: "\n\t",
        transient: false,
        nextAttemptAt: null,
      }),
    ).toThrow(/assistant_brain_event_payload_check|CHECK constraint failed/);
  });

  it("keeps answered questions and superseded status mutually exclusive in SQLite", () => {
    const { dm } = setupAssistant();
    const askQuestion = (brief: string) => {
      const task = brain.enqueueAssistantBrainTask(dm.id, { brief }, t0);
      brain.claimNextAssistantBrainTask(dm.id, t0);
      return brain.completeAssistantBrainAttempt(
        task.id,
        {
          attemptNumber: 1,
          consumedSteerSequence: 0,
          result: { kind: "question", text: `${brief}?` },
        },
        t0,
      ).result;
    };
    const question = askQuestion("Occupied question");
    const occupiedSource = presentQuestionForAnswer(dm.id, question.id, t0);
    const continuation = brain.enqueueAssistantBrainTask(
      dm.id,
      { brief: "Answer occupied question", replyToResultId: question.id },
      t0,
      { sourceMessageId: occupiedSource },
    );
    expect(() =>
      sqlite
        .prepare(
          `UPDATE assistant_brain_result
           SET answered_by_task_id = ?, delivery_status = 'superseded',
               superseded_at = ?, superseded_reason = 'stale'
           WHERE id = ?`,
        )
        .run(continuation.id, t0.getTime(), question.id),
    ).toThrow(/assistant_brain_result_binding_update|CHECK constraint failed/);
    expect(() =>
      sqlite
        .prepare(
          `UPDATE assistant_brain_result
           SET delivery_status = 'superseded', superseded_at = ?, superseded_reason = 'stale'
           WHERE id = ?`,
        )
        .run(t0.getTime(), question.id),
    ).toThrow(/assistant_brain_result_binding_update|CHECK constraint failed/);
    expect(brain.getAssistantBrainResult(question.id)).toMatchObject({
      deliveryStatus: "delivered",
      answeredByTaskId: continuation.id,
      supersededAt: null,
      supersededReason: null,
    });
    brain.cancelAssistantBrainTask(continuation.id, "user", t0);
    expect(brain.getAssistantBrainResult(question.id)).toMatchObject({
      deliveryStatus: "delivered",
      answeredByTaskId: null,
    });
    expect(() =>
      brain.supersedeAssistantBrainResult(question.id, "released by cancellation", t0),
    ).toThrow("只有待投递结果可以标记过期作废");
    const pendingQuestion = askQuestion("Pending superseded question");
    brain.supersedeAssistantBrainResult(pendingQuestion.id, "superseded while pending", t0);
    expect(() =>
      sqlite
        .prepare("UPDATE assistant_brain_result SET answered_by_task_id = ? WHERE id = ?")
        .run(continuation.id, pendingQuestion.id),
    ).toThrow(/CHECK constraint failed/);

    const completedQuestion = askQuestion("Answered question");
    const completedSource = presentQuestionForAnswer(dm.id, completedQuestion.id, t0);
    const answered = brain.enqueueAssistantBrainTask(
      dm.id,
      { brief: "Complete answer", replyToResultId: completedQuestion.id },
      t0,
      { sourceMessageId: completedSource },
    );
    brain.claimNextAssistantBrainTask(dm.id, t0);
    brain.completeAssistantBrainAttempt(
      answered.id,
      {
        attemptNumber: 1,
        consumedSteerSequence: 0,
        result: { kind: "message", text: "Answer delivered" },
      },
      t0,
    );
    expect(() => brain.supersedeAssistantBrainResult(completedQuestion.id, "too late", t0)).toThrow(
      "已回答的问题不能标记过期作废",
    );
    expect(() =>
      sqlite
        .prepare(
          `UPDATE assistant_brain_result
           SET delivery_status = 'superseded', superseded_at = ?,
               superseded_reason = 'stale'
           WHERE id = ?`,
        )
        .run(t0.getTime(), completedQuestion.id),
    ).toThrow(/assistant_brain_result_binding_update|CHECK constraint failed/);
  });
});
