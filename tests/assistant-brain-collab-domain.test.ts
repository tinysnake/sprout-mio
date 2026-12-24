import { describe, expect, it } from "vite-plus/test";
import { mkdtempSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "assistant-brain-collab-"));
process.env.DATABASE_URL = join(directory, "brain-collab.sqlite");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");

const { migrateDatabase } = await import("../src/db/migrate");
migrateDatabase();
const { db, sqlite } = await import("../src/db");
const { chat } = await import("../src/db/schema");
const { eq } = await import("drizzle-orm");
const { createProject } = await import("../src/domain/project");
const { createAgentProfile, addProjectMember } = await import("../src/domain/agent");
const chats = await import("../src/domain/chat");
const brain = await import("../src/domain/assistant-brain");
const collab = await import("../src/domain/collab");
const brainCollab = await import("../src/domain/assistant-brain-collab");
const { getChatSession } = await import("../src/domain/chat-session");

const ctx = { userId: "brain-collab-human", requestId: "req_brain_collab" };
sqlite
  .prepare(
    "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
  )
  .run(ctx.userId, "Collab Human", "brain-collab@test.example");

const project = createProject({ name: "Brain collab" }, ctx);
const assistant = createAgentProfile(
  {
    name: "小助手",
    purpose: "worker",
    model: "chat-side-model",
    effort: "medium",
    brainModel: "brain-model",
    brainEffort: "high",
  },
  ctx,
);
const leadWorker = createAgentProfile({ name: "Lead Worker", persona: "", harness: "pi" }, ctx);
sqlite.prepare("UPDATE agent_profile SET chat_side_enabled=1 WHERE id=?").run(assistant.id);
addProjectMember(project.id, assistant.id, ctx);
addProjectMember(project.id, leadWorker.id, ctx);
const dm = chats.createDirectChat(project.id, assistant.id, ctx).chat;

const t0 = new Date("2026-12-02T10:00:00.000Z");

function brainChatRows() {
  return sqlite
    .prepare(
      "SELECT id, kind, collab_kind, title, owner_id FROM chat WHERE project_id = ? AND kind = 'collab' AND collab_kind = 'brain'",
    )
    .all(project.id) as Array<{
    id: string;
    kind: string;
    collab_kind: string;
    title: string;
    owner_id: string;
  }>;
}

describe("小助手大脑普通协作只读记录", () => {
  it("懒创建一条稳定 brain 协作，右栏卡片显示大脑与任务状态", () => {
    expect(brainChatRows()).toHaveLength(0);
    const first = brain.enqueueAssistantBrainTask(
      dm.id,
      {
        brief: "检查发布说明",
        context: [{ source: "secret-source", text: "SECRET_CONTEXT_DO_NOT_EXPOSE" }],
      },
      t0,
    );
    const second = brain.enqueueAssistantBrainTask(dm.id, { brief: "整理风险" }, t0);
    expect(brainChatRows()).toHaveLength(1);
    const row = brainChatRows()[0];
    expect(row.title).toBe("大脑");
    expect(row.owner_id).toBe(ctx.userId);
    const session = getChatSession(row.id, ctx);
    expect(session.chat.kind).toBe("collab");
    expect(session.chat.collabKind).toBe("brain");
    expect(session.governance.canRenameTitle).toBe(false);
    expect(() =>
      chats.updateChatTitle(row.id, "改名", { kind: "human", userId: ctx.userId, ctx }),
    ).toThrow("大脑协作标题固定，不能重命名");

    const cards = collab.listCollabEntries(project.id, dm.id, ctx);
    const card = cards.find((item) => item.kind === "brain");
    expect(card).toBeDefined();
    expect(card).toMatchObject({
      chatId: row.id,
      kind: "brain",
      title: "大脑",
      participantSide: "initiator",
      counterpartLabel: "排队 2",
      lastMessagePreview: null,
      lastDeliveryStatus: null,
    });

    const view = brainCollab.getAssistantBrainCollabView(
      { projectId: project.id, collabChatId: row.id },
      ctx,
    );
    expect(view.state).toBe("queued");
    expect(view.title).toBe("大脑");
    expect(view.assistantName).toBe("小助手");
    expect(view.tasks.map((task) => task.id)).toEqual([first.id, second.id]);
    expect(view.tasks[0].brief).toBe("检查发布说明");
    expect(view.tasks[0]).not.toHaveProperty("context");
    expect(view.tasks[0]).not.toHaveProperty("brainId");
    expect(JSON.stringify(view)).not.toContain("SECRET_CONTEXT_DO_NOT_EXPOSE");
    expect(JSON.stringify(view)).not.toContain("secret-source");

    db.update(chat).set({ updatedAt: t0 }).where(eq(chat.id, row.id)).run();
    expect(brainChatRows()).toHaveLength(1);
  });

  it("取消只影响指定任务，不暴露也不能操作别的会话任务", () => {
    const row = brainChatRows()[0];
    const before = brainCollab.getAssistantBrainCollabView(
      { projectId: project.id, collabChatId: row.id },
      ctx,
    );
    const firstTask = before.tasks[0];
    const secondTask = before.tasks[1];
    expect(firstTask.status).toBe("queued");

    const afterCancel = brainCollab.cancelAssistantBrainCollabTask(
      { projectId: project.id, collabChatId: row.id, taskId: firstTask.id },
      ctx,
    );
    expect(afterCancel.tasks.find((task) => task.id === firstTask.id)?.status).toBe("cancelled");
    expect(afterCancel.tasks.find((task) => task.id === secondTask.id)?.status).toBe("queued");
    expect(afterCancel.state).toBe("queued");
    const card = collab
      .listCollabEntries(project.id, dm.id, ctx)
      .find((item) => item.kind === "brain");
    expect(card?.counterpartLabel).toBe("排队 1");

    const cancellingAgain = brainCollab.cancelAssistantBrainCollabTask(
      { projectId: project.id, collabChatId: row.id, taskId: firstTask.id },
      ctx,
    );
    expect(cancellingAgain.tasks.find((task) => task.id === firstTask.id)?.status).toBe(
      "cancelled",
    );

    expect(() =>
      brainCollab.cancelAssistantBrainCollabTask(
        { projectId: project.id, collabChatId: row.id, taskId: firstTask.id },
        { userId: "usr_outsider", requestId: "req_outsider" },
      ),
    ).toThrow();
    expect(() =>
      brainCollab.getAssistantBrainCollabView(
        { projectId: project.id, collabChatId: row.id },
        { userId: "usr_outsider", requestId: "req_outsider" },
      ),
    ).toThrow();
    expect(() =>
      brainCollab.cancelAssistantBrainCollabTask(
        { projectId: project.id, collabChatId: row.id, taskId: "abt_0000000000000000" },
        ctx,
      ),
    ).toThrow();
    expect(() =>
      brainCollab.getAssistantBrainCollabView({ projectId: project.id, collabChatId: row.id }, {
        userId: ctx.userId,
        requestId: "req_agent",
        agent: { runId: "run_x", agentProfileId: assistant.id },
      } as never),
    ).toThrow();
  });

  it("处理中与空闲状态映射，归档后仍可只读回看但不能取消", async () => {
    const row = brainChatRows()[0];
    const { assistantBrainCollabState, assistantBrainCollabStatusLabel } =
      await import("../src/contracts/assistant-brain-collab");
    expect(assistantBrainCollabState([{ status: "running" }])).toBe("processing");
    expect(assistantBrainCollabState([{ status: "retrying" }, { status: "queued" }])).toBe(
      "processing",
    );
    expect(assistantBrainCollabStatusLabel({ state: "processing", queuedCount: 2 })).toBe("处理中");
    expect(assistantBrainCollabStatusLabel({ state: "idle", queuedCount: 0 })).toBe("空闲");

    const tasks = brain.listAssistantBrainTasks(dm.id);
    const queued = tasks.find((task) => task.status === "queued")!;
    brainCollab.cancelAssistantBrainCollabTask(
      { projectId: project.id, collabChatId: row.id, taskId: queued.id },
      ctx,
    );
    expect(
      collab.listCollabEntries(project.id, dm.id, ctx).find((item) => item.kind === "brain")
        ?.counterpartLabel,
    ).toBe("空闲");
    expect(
      brainCollab.getAssistantBrainCollabView({ projectId: project.id, collabChatId: row.id }, ctx)
        .state,
    ).toBe("idle");

    const queuedAgain = brain.enqueueAssistantBrainTask(dm.id, { brief: "归档前排队" }, t0);
    db.update(chat).set({ archivedAt: t0 }).where(eq(chat.id, dm.id)).run();
    const readArchived = brainCollab.getAssistantBrainCollabView(
      { projectId: project.id, collabChatId: row.id },
      ctx,
    );
    expect(readArchived.tasks).toHaveLength(tasks.length + 1);
    expect(readArchived.tasks.at(-1)?.brief).toBe("归档前排队");
    expect(() =>
      brainCollab.cancelAssistantBrainCollabTask(
        { projectId: project.id, collabChatId: row.id, taskId: queuedAgain.id },
        ctx,
      ),
    ).toThrow();
  });
});
