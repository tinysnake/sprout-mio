import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startModelFixture } from "../../scripts/verify/lib/model-fixture.mjs";
import { buildSessionHandoff } from "../../src/domain/session-handoff";
import { composeChatSidePrompt } from "../../src/extension/chat-side-prompt";
import type { ChatSideContext } from "../../src/contracts/chat-side";

const root = resolve(import.meta.dirname, "../..");
const cleanups: (() => Promise<void> | void)[] = [];
const children = new Set<ReturnType<typeof spawn>>();

async function main() {
  const directory = mkdtempSync(join(tmpdir(), "session-handoff-runner-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const fixture = await startModelFixture({ privateDir: directory });
  cleanups.push(() => fixture.close());
  const sessionDirectory = join(directory, "sessions");
  mkdirSync(sessionDirectory, { recursive: true });

  function startRunner() {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", join(root, "scripts/pi-host-runner.mjs")],
      {
        cwd: root,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, PI_TELEMETRY: "0" },
      },
    );
    children.add(child);
    child.on("exit", () => children.delete(child));
    let stderr = "";
    let buffer = "";
    const events: Record<string, any>[] = [];
    const waiters = new Set<() => void>();
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const raw = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        try {
          events.push(JSON.parse(raw));
        } catch {}
      }
      for (const wake of waiters) wake();
    });
    const waitFor = (type: string, label: string) =>
      new Promise<Record<string, any>>((done, reject) => {
        const timer = setTimeout(
          () => finish(new Error(`${label}: timed out waiting for ${type}: ${stderr}`)),
          30000,
        );
        const finish = (error?: Error, event?: Record<string, any>) => {
          clearTimeout(timer);
          waiters.delete(check);
          child.off("exit", exited);
          if (error) reject(error);
          else {
            const index = events.indexOf(event!);
            if (index >= 0) events.splice(0, index + 1);
            done(event!);
          }
        };
        const check = () => {
          const failure = events.find((event) => event.type === "failure");
          if (failure) {
            let detail = "";
            try {
              fixture.assertHealthy();
            } catch (error) {
              detail = `\nfixture: ${error instanceof Error ? error.message : String(error)}`;
            }
            return finish(new Error(`${label}: ${JSON.stringify(failure)}${detail} ${stderr}`));
          }
          const event = events.find((event) => event.type === type);
          if (event) finish(undefined, event);
        };
        const exited = () => finish(new Error(`${label}: runner exited ${stderr}`));
        child.once("exit", exited);
        waiters.add(check);
        check();
      });
    const send = (command: Record<string, unknown>) =>
      child.stdin.write(`${JSON.stringify(command)}\n`);
    return { child, send, waitFor };
  }

  const sequenceAt = Date.UTC(2026, 10, 1, 8, 0, 0);
  const oldSessionId = "ses_old_handoff_fixture";
  const oldEntries = [
    { type: "session", id: oldSessionId, version: 3 },
    {
      type: "message",
      id: "old_e1",
      timestamp: new Date(sequenceAt - 60_000).toISOString(),
      message: { role: "user", content: [{ type: "text", text: "OLD_EARLIER_USER_SECRET" }] },
    },
    {
      type: "message",
      id: "old_e2",
      timestamp: new Date(sequenceAt - 59_000).toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "text", text: "OLD_EARLIER_ASSISTANT_SECRET" }],
      },
    },
    {
      type: "message",
      id: "old_e3",
      timestamp: new Date(sequenceAt - 58_000).toISOString(),
      message: {
        role: "toolResult",
        toolName: "sprout_status",
        content: [{ type: "text", text: "OLD_TOOL_RESULT_SECRET" }],
      },
    },
    {
      type: "message",
      id: "old_e4",
      timestamp: new Date(sequenceAt - 5_000).toISOString(),
      message: {
        role: "user",
        content: [{ type: "text", text: "OLD_LAST_USER_SECRET：请按顺序保留方案 A 和方案 B" }],
      },
    },
    {
      type: "message",
      id: "old_e5",
      timestamp: new Date(sequenceAt - 4_000).toISOString(),
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "方案 A：保留原 session\n方案 B：切换新 session\n结论：采用方案 B，因为需要交接\nOLD_LAST_ASSISTANT_SECRET",
          },
        ],
      },
    },
    {
      type: "message",
      id: "old_e6",
      timestamp: new Date(sequenceAt - 3_000).toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "text", text: "INCREMENT_AFTER_COVERAGE_SECRET" }],
      },
    },
  ];
  const oldFile = join(directory, `${oldSessionId}.jsonl`);
  const oldFileContent = `${oldEntries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
  writeFileSync(oldFile, oldFileContent);

  const summary = (input: {
    id: string;
    sessionId: string;
    previousSessionId: string | null;
    relationScore: number | null;
    detailed: string;
    brief: string;
    coverage: { entryId: string; line: number; at: number };
  }) => ({
    id: input.id,
    status: "completed",
    sessionId: input.sessionId,
    reviewedGeneration: 1,
    detailedSummary: input.detailed,
    briefSummary: input.brief,
    detailedTokens: 100,
    briefTokens: 50,
    coverageEntryId: input.coverage.entryId,
    coverageLine: input.coverage.line,
    coverageAt: input.coverage.at,
    previousSessionId: input.previousSessionId,
    relationPreviousSessionId: input.previousSessionId,
    relationScore: input.relationScore,
    replyEndedAt: sequenceAt - 4_000,
  });
  const built = buildSessionHandoff({
    previousSessionId: oldSessionId,
    summaryId: "sum_handoff_fixture",
    oldSessionContent: oldFileContent,
    now: sequenceAt,
    generations: [
      {
        generation: 3,
        sessionId: oldSessionId,
        startedAt: sequenceAt - 2_000_000,
        replyEndedAt: sequenceAt - 4_000,
        summary: summary({
          id: "sum_handoff_fixture",
          sessionId: oldSessionId,
          previousSessionId: "ses_older_two",
          relationScore: 87,
          detailed: "DETAILED_HANDOFF_SUMMARY_SECRET：正在实现 session 交接，结论采用方案 B。",
          brief: "详细代摘要",
          coverage: { entryId: "old_e5", line: 6, at: sequenceAt - 4_000 },
        }),
      },
      {
        generation: 2,
        sessionId: "ses_older_two",
        startedAt: sequenceAt - 4_000_000,
        replyEndedAt: sequenceAt - 2_000_000,
        summary: summary({
          id: "sum_older_two",
          sessionId: "ses_older_two",
          previousSessionId: "ses_older_three",
          relationScore: 55,
          detailed: "旧二代详细",
          brief: "BRIEF_OLDER_TWO_SECRET",
          coverage: { entryId: "older_e3", line: 3, at: sequenceAt - 3_900_000 },
        }),
      },
      {
        generation: 1,
        sessionId: "ses_older_three",
        startedAt: sequenceAt - 6_000_000,
        replyEndedAt: sequenceAt - 4_000_000,
        summary: summary({
          id: "sum_older_three",
          sessionId: "ses_older_three",
          previousSessionId: null,
          relationScore: null,
          detailed: "旧三代详细",
          brief: "BRIEF_OLDER_THREE_SECRET",
          coverage: { entryId: "older_e2", line: 2, at: sequenceAt - 5_900_000 },
        }),
      },
    ],
  });
  assert.ok(built.ok);
  const handoff = built.handoff;

  const profileId = "cfg_00000000-0000-4000-8000-000000000000";
  const profile = {
    id: profileId,
    name: "Handoff fixture agent",
    persona: "Handoff fixture persona.",
    description: "Handoff fixture",
    jobTitle: "Worker",
    harness: "pi",
    model: fixture.model("status"),
    updatedAt: "2026-10-24T00:00:00.000Z",
  };
  const chatProfile = { ...profile, model: fixture.model("chatOwner") };
  const remote = {
    endpoint: "http://127.0.0.1:1/api/remote/agent",
    secret: randomBytes(32).toString("base64url"),
    projectId: "prj_00000000",
  };
  const promptCommand = (id: string, text: string) => ({
    type: "prompt",
    id,
    messageId: `message-${id}`,
    text,
    turnContext: {
      runId: id,
      serializedText: text,
      contentHash: createHash("sha256").update(text).digest("hex"),
    },
  });

  // Working side: brand new session with handoff material persisted and visible on every turn.
  const newWorkingSessionId = "ses_new_handoff_fixture";
  const workingOpen = {
    type: "open",
    side: "working",
    id: "run_00000001",
    instanceId: "ins_handoff_fixture",
    sessionId: newWorkingSessionId,
    sessionDirectory,
    cwd: directory,
    agentDir: fixture.agentDir,
    profileDir: fixture.profileDir,
    providerDir: fixture.profileDir,
    extensionPath: join(root, "pi/sprout-extension.ts"),
    purpose: "worker",
    situation: { kind: "dm_worker" },
    projectContext: { kind: "coding" },
    resources: { kind: "disabled" },
    profile,
    handoff,
    remote,
  };
  const working = startRunner();
  working.send(workingOpen);
  const workingReady = await working.waitFor("ready", "working new session open");
  const snapshot = workingReady.snapshot;
  assert.equal(snapshot.sessionId, newWorkingSessionId);
  assert.equal(snapshot.handoff.summaryId, "sum_handoff_fixture");
  assert.equal(snapshot.handoff.previousSessionId, oldSessionId);
  const workingSessionFile: string = snapshot.sessionFile;
  assert.ok(workingSessionFile, "new session file path exposed");
  assert.notEqual(workingSessionFile, oldFile, "old session file is not reused or modified");
  assert.equal(readFileSync(oldFile, "utf8"), oldFileContent, "old session file stays untouched");
  assert.ok(snapshot.tools.includes("sprout_retrospect"));
  assert.ok(snapshot.tools.includes("sprout_task_list"));

  {
    const before = fixture.receivedRequests().length;
    fixture.arm("status", {
      expectedUserPrefix: "NEW_BUSINESS_INPUT_ONLY",
      steps: [],
      reply: "first new session answer",
    });
    working.send(promptCommand("run_00000001", "NEW_BUSINESS_INPUT_ONLY"));
    await working.waitFor("settled", "working first turn");
    fixture.assertDrained();
    const requests = fixture.receivedRequests().slice(before);
    assert.equal(requests.length, 1);
    const request = requests[0]!;
    const users = request.messages.filter((message: any) => message.role === "user");
    const tools = request.messages.filter((message: any) => message.role === "tool");
    assert.equal(users.length, 1, "first new session turn only carries the new user input");
    assert.equal(tools.length, 0, "old tool results are not replayed as tool messages");
    assert.ok(JSON.stringify(users[0]).includes("NEW_BUSINESS_INPUT_ONLY"));
    assert.ok(!JSON.stringify(users[0]).includes("OLD_LAST_USER_SECRET"));
    assert.ok(!JSON.stringify(users[0]).includes("OLD_EARLIER_USER_SECRET"));
    const system = request.messages.find((message: any) => message.role === "system")!
      .content as string;
    for (const expected of [
      "DETAILED_HANDOFF_SUMMARY_SECRET",
      "BRIEF_OLDER_TWO_SECRET",
      "BRIEF_OLDER_THREE_SECRET",
      "ses_older_two",
      "ses_older_three",
      "87%",
      "55%",
      "接续本代工作有多依赖上一代",
      "不是新的用户请求",
      "OLD_LAST_USER_SECRET",
      "OLD_LAST_ASSISTANT_SECRET",
      "INCREMENT_AFTER_COVERAGE_SECRET",
      "sprout_retrospect",
      "覆盖至记录 old_e5",
      "第 6 行",
    ])
      assert.ok(system.includes(expected), `system prompt should include ${expected}`);
    assert.ok(
      !system.includes("OLD_TOOL_RESULT_SECRET"),
      "covered old tool result is not in handoff",
    );
    const requestTools = request.tools
      .map((tool: any) => String(tool.function.name))
      .sort((a, b) => a.localeCompare(b));
    assert.deepEqual(requestTools, snapshot.tools);
    assert.ok(requestTools.includes("sprout_retrospect"));
    assert.ok(requestTools.includes("sprout_task_list"));
  }
  assert.ok(existsSync(workingSessionFile), "new session file created after first branch entry");
  const rawWorkingSession = readFileSync(workingSessionFile, "utf8");
  assert.ok(rawWorkingSession.includes('"customType":"sprout_session_handoff"'));
  assert.ok(rawWorkingSession.includes(oldSessionId));
  working.send({ type: "close", id: "run_00000001" });
  await once(working.child, "exit");

  // Reopen the same new session without passing handoff: persisted custom entry keeps prompt visible.
  const reopened = startRunner();
  reopened.send({
    ...workingOpen,
    id: "run_00000002",
    sessionFile: workingSessionFile,
  });
  const reopenedReady = await reopened.waitFor("ready", "working reopened");
  assert.equal(reopenedReady.snapshot.sessionId, newWorkingSessionId);
  assert.equal(reopenedReady.snapshot.handoff.summaryId, "sum_handoff_fixture");
  {
    const before = fixture.receivedRequests().length;
    fixture.arm("status", {
      expectedUserPrefix: "SECOND_TURN_SAME_SESSION",
      steps: [],
      reply: "second same session answer",
    });
    reopened.send(promptCommand("run_00000002", "SECOND_TURN_SAME_SESSION"));
    await reopened.waitFor("settled", "working second turn");
    fixture.assertDrained();
    const requests = fixture.receivedRequests().slice(before);
    assert.equal(requests.length, 1);
    const request = requests[0]!;
    const system = request.messages.find((message: any) => message.role === "system")!
      .content as string;
    assert.ok(
      system.includes("DETAILED_HANDOFF_SUMMARY_SECRET"),
      "handoff remains visible on restart",
    );
    assert.ok(system.includes("接续本代工作有多依赖上一代"));
    const users = request.messages.filter((message: any) => message.role === "user");
    assert.equal(users.length, 2, "same session retains previous new turn history");
    assert.ok(JSON.stringify(users[0]).includes("NEW_BUSINESS_INPUT_ONLY"));
    assert.ok(JSON.stringify(users[1]).includes("SECOND_TURN_SAME_SESSION"));
    assert.ok(!request.messages.some((message: any) => message.role === "tool"));
  }
  reopened.send({ type: "close", id: "run_00000002" });
  await once(reopened.child, "exit");
  assert.equal(readFileSync(oldFile, "utf8"), oldFileContent);
  assert.ok(readFileSync(workingSessionFile, "utf8").startsWith(rawWorkingSession));

  // Chat side: fixed prompt, tool allowlist and retrospect availability preserved alongside handoff.
  const chatSide: ChatSideContext = {
    assistantDm: true,
    project: {
      id: "prj_00000000",
      name: "Handoff Chat Project",
      kind: "coding",
      description: "Fixture chat project description",
      agentPrompt: "Fixture chat project prompt",
    },
    agent: {
      id: profileId,
      name: profile.name,
      jobTitle: profile.jobTitle,
      description: profile.description,
      persona: profile.persona,
    },
  };
  const chatSessionId = randomUUID();
  const chat = startRunner();
  chat.send({
    type: "open",
    side: "chat",
    id: "run_00000003",
    instanceId: "ins_handoff_chat_fixture",
    sessionId: chatSessionId,
    sessionDirectory,
    cwd: directory,
    agentDir: fixture.agentDir,
    profileDir: fixture.profileDir,
    providerDir: fixture.profileDir,
    extensionPath: join(root, "pi/sprout-extension.ts"),
    purpose: "assistant",
    situation: { kind: "assistant" },
    projectContext: { kind: "coding" },
    chatSide,
    resources: { kind: "disabled" },
    profile: chatProfile,
    handoff,
    remote,
  });
  const chatReady = await chat.waitFor("ready", "chat open");
  assert.equal(chatReady.snapshot.sessionId, chatSessionId);
  assert.ok(chatReady.snapshot.sessionFile);
  assert.deepEqual(
    [...chatReady.snapshot.tools].sort((a, b) => a.localeCompare(b)),
    [
      "sprout_dispatch",
      "sprout_load_skill",
      "sprout_observe",
      "sprout_retrospect",
      "sprout_status",
      "sprout_watch",
    ],
  );
  {
    const before = fixture.receivedRequests().length;
    fixture.arm("chatOwner", {
      expectedUserPrefix: "CHAT_HANDOFF_NEW_INPUT",
      steps: [],
      reply: "chat answer",
    });
    chat.send(promptCommand("run_00000003", "CHAT_HANDOFF_NEW_INPUT"));
    await chat.waitFor("settled", "chat turn");
    fixture.assertDrained();
    const requests = fixture.receivedRequests().slice(before);
    assert.equal(requests.length, 1);
    const request = requests[0]!;
    assert.deepEqual(
      request.tools
        .map((tool: any) => String(tool.function.name))
        .sort((a, b) => a.localeCompare(b)),
      [
        "sprout_dispatch",
        "sprout_load_skill",
        "sprout_observe",
        "sprout_retrospect",
        "sprout_status",
        "sprout_watch",
      ],
    );
    const system = request.messages.find((message: any) => message.role === "system")!
      .content as string;
    assert.ok(
      system.startsWith(composeChatSidePrompt(chatSide)),
      "fixed chat prompt remains intact",
    );
    assert.ok(system.includes("DETAILED_HANDOFF_SUMMARY_SECRET"));
    assert.ok(system.includes("关系度") || system.includes("接续本代工作有多依赖上一代"));
    assert.ok(system.includes("sprout_retrospect"));
    const users = request.messages.filter((message: any) => message.role === "user");
    assert.equal(users.length, 1);
    assert.ok(JSON.stringify(users[0]).includes("CHAT_HANDOFF_NEW_INPUT"));
    assert.ok(!JSON.stringify(users[0]).includes("OLD_LAST_USER_SECRET"));
  }
  chat.send({ type: "close", id: "run_00000003" });
  await once(chat.child, "exit");

  assert.equal(readFileSync(oldFile, "utf8"), oldFileContent);
  console.log("session handoff real runner PASS; old session untouched; paidModelCalls=0");
}

try {
  await main();
} finally {
  for (const child of children) {
    try {
      child.kill("SIGTERM");
    } catch {}
  }
  for (const cleanup of cleanups.reverse()) await cleanup();
}
