import { afterAll, describe, expect, it } from "vite-plus/test";
import { mkdtempSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "agent-side-model-"));
process.env.DATABASE_URL = join(directory, "side-model.sqlite");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");

const { migrateDatabase } = await import("../src/db/migrate");
migrateDatabase();
const { sqlite } = await import("../src/db");
const { createProject } = await import("../src/domain/project");
const { createAgentProfile, getAgentProfile, updateAgentProfile } =
  await import("../src/domain/agent");
const { AGENT_SIDE, resolveSideModel } = await import("../src/contracts/agent-execution");

const ctx = { userId: "side-model-human", requestId: "req_side_model" };
sqlite
  .prepare(
    "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
  )
  .run(ctx.userId, "Human", "side-model@test.example");

const project = createProject({ name: "Side model project" }, ctx);
const assistantId = project.leadProfileId!;
const worker = createAgentProfile(
  { name: "Worker", model: "provider/worker-model", effort: "off" },
  ctx,
);

afterAll(() => {
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("Agent 工作侧与对话侧模型配置", () => {
  it("小助理分别保存工作侧与对话侧模型和思考强度", () => {
    const updated = updateAgentProfile(
      assistantId,
      {
        workingModel: "provider/working-model",
        workingEffort: "high",
        model: "provider/chat-model",
        effort: "low",
      },
      ctx,
    );
    expect(updated.model).toBe("provider/chat-model");
    expect(updated.effort).toBe("low");
    expect(updated.workingModel).toBe("provider/working-model");
    expect(updated.workingEffort).toBe("high");

    const row = sqlite
      .prepare(
        "SELECT model, effort, chat_side_model, chat_side_effort FROM agent_profile WHERE id=?",
      )
      .get(assistantId) as {
      model: string | null;
      effort: string | null;
      chat_side_model: string | null;
      chat_side_effort: string | null;
    };
    expect(row).toEqual({
      model: "provider/working-model",
      effort: "high",
      chat_side_model: "provider/chat-model",
      chat_side_effort: "low",
    });
  });

  it("工作侧优先用自身配置；对话模型留空时沿用工作侧配置", () => {
    const withBoth = {
      model: "provider/working-model",
      effort: "high",
      chatSideEnabled: true,
      chatSideModel: "provider/chat-model",
      chatSideEffort: "low",
    };
    expect(resolveSideModel(withBoth, AGENT_SIDE.working)).toEqual({
      model: "provider/working-model",
      effort: "high",
    });
    expect(resolveSideModel(withBoth, AGENT_SIDE.chat)).toEqual({
      model: "provider/chat-model",
      effort: "low",
    });

    const chatInheritsWorking = {
      ...withBoth,
      chatSideModel: null,
      chatSideEffort: null,
    };
    expect(resolveSideModel(chatInheritsWorking, AGENT_SIDE.working)).toEqual({
      model: "provider/working-model",
      effort: "high",
    });
    expect(resolveSideModel(chatInheritsWorking, AGENT_SIDE.chat)).toEqual({
      model: "provider/working-model",
      effort: "high",
    });

    const chatModelWithoutEffort = {
      ...withBoth,
      chatSideModel: "provider/chat-model",
      chatSideEffort: null,
    };
    expect(resolveSideModel(chatModelWithoutEffort, AGENT_SIDE.chat)).toEqual({
      model: "provider/chat-model",
      effort: null,
    });
  });

  it("普通 Agent 只配置工作侧模型", () => {
    expect(worker.model).toBe("provider/worker-model");
    expect(worker.effort).toBe("off");
    expect(worker.workingModel).toBeUndefined();
    expect(worker.workingEffort).toBeUndefined();

    const updated = updateAgentProfile(
      worker.id,
      { model: "provider/worker-model-2", effort: "max" },
      ctx,
    );
    expect(updated.model).toBe("provider/worker-model-2");
    expect(updated.effort).toBe("max");
    expect(updated.workingModel).toBeUndefined();
    expect(getAgentProfile(worker.id, ctx).model).toBe("provider/worker-model-2");
    const row = sqlite
      .prepare(
        "SELECT model, effort, chat_side_model, chat_side_effort FROM agent_profile WHERE id=?",
      )
      .get(worker.id) as {
      model: string | null;
      effort: string | null;
      chat_side_model: string | null;
      chat_side_effort: string | null;
    };
    expect(row).toEqual({
      model: "provider/worker-model-2",
      effort: "max",
      chat_side_model: null,
      chat_side_effort: null,
    });
  });
});
