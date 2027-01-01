import { afterAll, expect, it } from "vite-plus/test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { Effect } from "effect";
import type { PiHostCommand } from "../src/server/pi-host/protocol";

const directory = mkdtempSync(join(tmpdir(), "delegation-input-dispatch-"));
process.env.DATABASE_URL = join(directory, "test.sqlite");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("base64url");
process.env.SKILL_WIRE_CAPTURE = join(directory, "wire.jsonl");
const { startRuntime, shutdownRuntime } = await import("../src/server/runtime");
await startRuntime();
const { sqlite } = await import("../src/db");
const { createProject } = await import("../src/domain/project");
const { createAgentProfile, addProjectMember } = await import("../src/domain/agent");
const chats = await import("../src/domain/chat");
const runs = await import("../src/domain/agent-run");
const { PiSessionProcess } = await import("../src/server/pi-host/process");
const { executeRun } = await import("../src/server/pi-host/run");
const ctx = { userId: "dispatch-owner", requestId: "req_skill_dispatch" };
sqlite
  .prepare(
    "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
  )
  .run(ctx.userId, "Human", "{{EMAIL_f4svbdkf}}");
const project = createProject({ name: "Dispatch" }, ctx);
const lead = createAgentProfile({ name: "Lead", harness: "pi", persona: "" }, ctx);
const other = createAgentProfile({ name: "Other", harness: "pi", persona: "" }, ctx);
for (const agent of [lead, other]) addProjectMember(project.id, agent.id, ctx);
const leadChat = chats.createDirectChat(project.id, lead.id, ctx);
const sourceChat = chats.createDirectChat(project.id, other.id, ctx);
const runner = resolve("tests/fixtures/skill-capture-runner.mjs");
afterAll(async () => {
  await shutdownRuntime("delegation-input-dispatch-test");
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});

it("dispatches a crew-resource lead input that has no delegation delivery row", async () => {
  const message = chats.sendMessage(
    sourceChat.chat.id,
    { senderKind: "human", senderId: ctx.userId, body: '{"resourceRequestId":"r1"}' },
    ctx,
  );
  sqlite
    .prepare(
      "UPDATE message SET sender_kind='crew_resource_event', delegation_prompt_for_chat_id=? WHERE id=?",
    )
    .run(leadChat.chat.id, message.id);
  const instance = chats.ensureInstance(leadChat.chat.id, lead.id, ctx);
  const runId = runs.attachDelegationInput(message.id, leadChat.chat.id, instance.id, project.id);
  const work = runs.queuedRunWork().find((candidate) => candidate.run.id === runId)!;
  class SettleAfterPrompt extends PiSessionProcess {
    override prompt(prepared: Parameters<InstanceType<typeof PiSessionProcess>["prompt"]>[0]) {
      const sent = super.prompt(prepared);
      chats.sendMessage(
        leadChat.chat.id,
        { senderKind: "human", senderId: ctx.userId, body: "next" },
        ctx,
      );
      return sent;
    }
  }
  await Effect.runPromise(
    executeRun(work, new SettleAfterPrompt(work.run.id, runner), { isStopping: () => false }),
  );
  const wire = readFileSync(process.env.SKILL_WIRE_CAPTURE!, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as PiHostCommand);
  expect(wire.find((command) => command.type === "prompt")?.messageId).toBe(message.id);
  const delivered = sqlite
    .prepare("SELECT disposition FROM agent_run_input WHERE run_id=? AND message_id=?")
    .get(runId, message.id) as { disposition: string } | undefined;
  expect(delivered).toEqual({ disposition: "delivered" });
  expect(runs.listAgentRunInputs(runId, ctx).some((input) => input.messageId === message.id)).toBe(
    false,
  );
});
