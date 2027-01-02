import { afterAll, describe, expect, it } from "vite-plus/test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Effect } from "effect";

const directory = mkdtempSync(join(tmpdir(), "assistant-skill-routing-"));
process.env.DATABASE_URL = join(directory, "routing.sqlite");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("base64url");
process.env.SKILL_WIRE_CAPTURE = join(directory, "wire.jsonl");

const { startRuntime, shutdownRuntime, machineRuntimeContext } =
  await import("../src/server/runtime");
await startRuntime();
const { sqlite } = await import("../src/db");
const { createProject } = await import("../src/domain/project");
const { getAgentProfile } = await import("../src/domain/agent");
const chats = await import("../src/domain/chat");
const runs = await import("../src/domain/agent-run");
const { resolveSkillScope, readSkillCatalog, listChatSkillChoices } =
  await import("../src/server/pi-host/skills");
const { prepareChatSideMessage } = await import("../src/server/message-skills");
const { PiSessionProcess } = await import("../src/server/pi-host/process");
const { executeRun } = await import("../src/server/pi-host/run");
const { issueRemoteToolGrant, revokeRemoteToolGrant, remoteAgentResponse } =
  await import("../src/server/remote-agent-gateway");
const { initializeRequestContext } = await import("../src/server/request-context");
const { composeChatSideSkillsPrompt } = await import("../src/extension/chat-side-skills");
const { assistantCallSchema, loadSkillInputSchema, ASSISTANT_TOOL_SPEC } =
  await import("../src/contracts/assistant");

const ctx = { userId: "routing-human", requestId: "req_routing_human" };
const otherCtx = { userId: "routing-other", requestId: "req_routing_other" };
for (const user of [ctx, otherCtx])
  sqlite
    .prepare(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
    )
    .run(user.userId, user.userId, `${user.userId}@example.test`);

const project = createProject({ name: "Skill routing" }, ctx);
const assistant = getAgentProfile(project.leadProfileId!, ctx);
const scope = resolveSkillScope(project.id, ctx);
mkdirSync(join(scope.resourceCwd, ".git"), { recursive: true });
function writeSkill(
  target: ReturnType<typeof resolveSkillScope>,
  name: string,
  description: string,
  body: string,
  hidden = false,
) {
  const folder = join(target.profileDir, "skills", name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n${hidden ? "disable-model-invocation: true\n" : ""}---\n${body}\n`,
  );
}
writeSkill(scope, "visible-skill", "Visible routing skill", "VISIBLE_ROUTING_BODY");
writeSkill(scope, "hidden-skill", "Hidden routing skill", "HIDDEN_ROUTING_BODY", true);
writeSkill(scope, "hidden-uninvoked", "Uninvoked hidden skill", "UNINVOKED_BODY", true);

const direct = chats.createDirectChat(project.id, assistant.id, ctx);
chats.sendMessage(
  direct.chat.id,
  { senderKind: "human", senderId: ctx.userId, body: "先看 📖hidden-skill" },
  ctx,
);
const chatRun = runs.listAgentRuns(direct.chat.id, ctx)[0]!;
const transport = join(directory, "chat-transport.mjs");
writeFileSync(
  transport,
  "import {createInterface} from 'node:readline';createInterface({input:process.stdin}).on('line',line=>{if(JSON.parse(line).type==='close')process.exit(0)});",
);
const chatProcess = new PiSessionProcess(chatRun.id, transport);
const runtimeCtx = { ...(await machineRuntimeContext()), requestId: ctx.requestId };
const chatGrant = issueRemoteToolGrant(chatRun.id, chatProcess, runtimeCtx);
runs.transitionAgentRun(
  chatRun.id,
  "running",
  {
    configSnapshot: {
      purpose: "assistant",
      side: "chat",
      provider: "fixture",
      model: "none",
      thinking: "off",
      tools: [],
      extensions: [],
      sessionId: chatRun.sessionId,
      sessionFile: join(directory, `${chatRun.id}.jsonl`),
      cwd: directory,
      sdkVersion: "fixture",
      profile: {
        purpose: "assistant",
        id: assistant.id,
        name: assistant.name,
        persona: assistant.persona,
        harness: "pi",
        updatedAt: assistant.updatedAt,
      },
    },
  },
  ctx,
);
const second = chats.sendMessage(
  direct.chat.id,
  {
    senderKind: "human",
    senderId: ctx.userId,
    body: "继续 📖hidden-skill 和 📖visible-skill",
  },
  ctx,
);
const cancelled = chats.sendMessage(
  direct.chat.id,
  { senderKind: "human", senderId: ctx.userId, body: "忽略 📖cancelled-only" },
  ctx,
);
sqlite
  .prepare(
    "UPDATE agent_run_input SET disposition='cancelled', cancelled_at=unixepoch(), cancel_reason='human_stop' WHERE message_id=?",
  )
  .run(cancelled.id);

async function invoke(type: string, input: unknown) {
  const request = new Request("http://127.0.0.1/api/remote/agent", {
    method: "POST",
    headers: {
      authorization: `Bearer ${chatGrant.secret}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ version: 2, call: { type, input } }),
  });
  initializeRequestContext(request);
  const response = await remoteAgentResponse(request);
  return { status: response.status, body: await response.json() };
}

class CapturingProcess extends PiSessionProcess {
  readonly prompts = new Map<string, string>();
  override async prompt(prepared: Parameters<InstanceType<typeof PiSessionProcess>["prompt"]>[0]) {
    this.prompts.set(this.id, prepared.text);
    return { text: "fixture complete", stopReason: "stop" };
  }
}

afterAll(async () => {
  revokeRemoteToolGrant(chatRun.id, runtimeCtx);
  await chatProcess.close();
  await shutdownRuntime("assistant-skill-routing-done");
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("assistant skill routing", () => {
  it("catalogs hidden flags, lists hidden choices, and composes only visible chat-side prompt skills", async () => {
    for (const [name, hidden] of [
      ["visible-skill", false],
      ["hidden-skill", true],
      ["hidden-uninvoked", true],
    ] as const) {
      const catalog = await readSkillCatalog(scope, "fresh");
      expect(catalog.byName.get(name)?.disableModelInvocation).toBe(hidden);
    }
    const choices = await listChatSkillChoices(direct.chat.id, ctx);
    expect(choices.items.map((item) => item.name)).toEqual(
      expect.arrayContaining(["visible-skill", "hidden-skill", "hidden-uninvoked"]),
    );
    const catalog = await readSkillCatalog(scope, "fresh");
    const prompt = composeChatSideSkillsPrompt(
      [...catalog.byName.values()].map((definition) => ({
        name: definition.option.name,
        description: definition.option.description,
        disableModelInvocation: definition.disableModelInvocation,
      })),
    );
    expect(prompt).toContain("visible-skill");
    expect(prompt).toContain("Visible routing skill");
    expect(prompt).toContain("sprout_load_skill({name})");
    expect(prompt).not.toContain("hidden-skill");
    expect(prompt).not.toContain("hidden-uninvoked");
    expect(prompt).not.toContain("Hidden routing skill");
    expect(prompt).not.toContain("Uninvoked hidden skill");
    expect(prompt).not.toContain(scope.profileDir);
    expect(prompt).not.toContain("SKILL.md");
    expect(
      composeChatSideSkillsPrompt([
        {
          name: "hidden-skill",
          description: "Hidden routing skill",
          disableModelInvocation: true,
        },
      ]),
    ).toBe("");

    expect(ASSISTANT_TOOL_SPEC.sprout_load_skill.call).toBe("load_skill");
    expect(
      assistantCallSchema.safeParse({ type: "load_skill", input: { name: "visible-skill" } })
        .success,
    ).toBe(true);
    expect(
      loadSkillInputSchema.safeParse({ name: "visible-skill", projectId: "prj_x" }).success,
    ).toBe(false);
    expect(loadSkillInputSchema.safeParse({ name: "Bad Name" }).success).toBe(false);
  });

  it("prepares chat descriptions, serves visible/invoked-hidden loads, and dispatches unique Human skills to working-side expansion", async () => {
    const routingCatalog = await readSkillCatalog(scope, "fresh");
    const chatPrepared = await prepareChatSideMessage(
      { projectId: project.id, chatId: direct.chat.id, messageId: second.id },
      {
        kind: "enabled",
        skillRevision: routingCatalog.revision,
        skillPaths: routingCatalog.skillPaths,
        promptPaths: [],
      },
      ctx,
    );
    expect(chatPrepared.text).toContain(
      '<invoked_skill name="hidden-skill" description="Hidden routing skill" />',
    );
    expect(chatPrepared.text).toContain(
      '<invoked_skill name="visible-skill" description="Visible routing skill" />',
    );
    expect(chatPrepared.text).toContain("sprout_load_skill");
    expect(chatPrepared.text).toContain("sprout_dispatch");
    expect(chatPrepared.text).not.toContain("HIDDEN_ROUTING_BODY");
    expect(chatPrepared.text).not.toContain("VISIBLE_ROUTING_BODY");
    expect(
      chats.listMessages(direct.chat.id, ctx).find((message) => message.id === second.id)?.body,
    ).toBe(second.body);

    const visibleLoad = await invoke("load_skill", { name: "visible-skill" });
    expect(visibleLoad.body).toMatchObject({
      ok: true,
      data: { name: "visible-skill", description: "Visible routing skill" },
    });
    expect(visibleLoad.body.data.content).toContain("VISIBLE_ROUTING_BODY");
    expect(visibleLoad.body.data.content).not.toContain("SKILL.md");
    expect(visibleLoad.body.data.content).not.toContain(scope.profileDir);
    const hiddenLoad = await invoke("load_skill", { name: "hidden-skill" });
    expect(hiddenLoad.body).toMatchObject({
      ok: true,
      data: { name: "hidden-skill", description: "Hidden routing skill" },
    });
    expect(hiddenLoad.body.data.content).toContain("HIDDEN_ROUTING_BODY");
    for (const name of ["hidden-uninvoked", "missing-skill"]) {
      const denied = await invoke("load_skill", { name });
      expect(denied.body.ok).toBe(false);
      expect(denied.body.error.code).toBe("not_found");
    }

    const dispatched = await invoke("dispatch", {
      projectId: project.id,
      body: "请去工作侧处理",
    });
    expect(dispatched.body.ok).toBe(true);
    const workRunId = dispatched.body.data.runId as string;
    expect(
      (
        await invoke("dispatch", {
          projectId: project.id,
          body: "请去工作侧处理",
        })
      ).body,
    ).toMatchObject({ ok: true, data: { runId: workRunId } });
    const workMessage = sqlite
      .prepare(
        "SELECT id, body FROM message WHERE chat_id=? AND sender_kind='assistant_work_input' ORDER BY rowid DESC",
      )
      .get(direct.chat.id) as { id: string; body: string };
    expect(workMessage.body).toContain("请去工作侧处理");
    expect(workMessage.body).toContain("[Human 调用的技能，工作侧需要加载]");
    expect(workMessage.body.match(/📖hidden-skill/g)).toHaveLength(1);
    expect(workMessage.body.match(/📖visible-skill/g)).toHaveLength(1);
    expect(workMessage.body).not.toContain("cancelled-only");
    expect(
      sqlite
        .prepare("SELECT name FROM message_skill WHERE message_id=? ORDER BY start")
        .all(workMessage.id),
    ).toEqual([{ name: "hidden-skill" }, { name: "visible-skill" }]);

    const work = runs.queuedRunWork().find(({ run }) => run.id === workRunId);
    expect(work).toBeDefined();
    const captureRunner = resolve("tests/fixtures/skill-capture-runner.mjs");
    const workProcess = new CapturingProcess(workRunId, captureRunner);
    await Effect.runPromise(
      executeRun(work!, workProcess, {
        isStopping: () => false,
      }),
    );
    const workPrompt = workProcess.prompts.get(workRunId)!;
    expect(workPrompt).toContain("请去工作侧处理");
    expect(workPrompt).toContain("HIDDEN_ROUTING_BODY");
    expect(workPrompt).toContain("VISIBLE_ROUTING_BODY");
    expect(workPrompt.match(/<skill name="hidden-skill"/g)).toHaveLength(1);
    expect(workPrompt.match(/<skill name="visible-skill"/g)).toHaveLength(1);

    const chatProject = createProject({ name: "Chat skill prompt" }, otherCtx);
    const chatScope = resolveSkillScope(chatProject.id, otherCtx);
    mkdirSync(join(chatScope.resourceCwd, ".git"), { recursive: true });
    writeSkill(chatScope, "chat-hidden", "Chat hidden description", "CHAT_HIDDEN_BODY", true);
    const chatDirect = chats.createDirectChat(chatProject.id, chatProject.leadProfileId!, otherCtx);
    chats.sendMessage(
      chatDirect.chat.id,
      {
        senderKind: "human",
        senderId: otherCtx.userId,
        body: "只在对话回答 📖chat-hidden",
      },
      otherCtx,
    );
    const chatOnlyRun = runs.listAgentRuns(chatDirect.chat.id, otherCtx)[0]!;
    const chatOnlyWork = runs.queuedRunWork().find(({ run }) => run.id === chatOnlyRun.id);
    expect(chatOnlyWork).toBeDefined();
    const chatOnlyProcess = new CapturingProcess(chatOnlyRun.id, captureRunner);
    await Effect.runPromise(
      executeRun(chatOnlyWork!, chatOnlyProcess, {
        isStopping: () => false,
      }),
    );
    const chatPrompt = chatOnlyProcess.prompts.get(chatOnlyRun.id)!;
    expect(chatPrompt).toContain(
      '<invoked_skill name="chat-hidden" description="Chat hidden description" />',
    );
    expect(chatPrompt).toContain("sprout_load_skill");
    expect(chatPrompt).not.toContain("CHAT_HIDDEN_BODY");
  });
});
