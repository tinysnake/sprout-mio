import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startModelFixture } from "../../scripts/verify/lib/model-fixture.mjs";
import { OBSERVE_STALE_TEXT } from "../../src/extension/chat-side-observation";

const root = resolve(import.meta.dirname, "../..");
const cleanups: (() => Promise<void> | void)[] = [];
const children = new Set<ReturnType<typeof spawn>>();

async function main() {
  const directory = mkdtempSync(join(tmpdir(), "chat-side-stage2-runner-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const fixture = await startModelFixture({ privateDir: directory });
  cleanups.push(() => fixture.close());

  let observeNumber = 0;
  function observeResponse() {
    observeNumber += 1;
    const observedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, observeNumber)).toISOString();
    const marker = `FULL_OBSERVE_MARKER_${observeNumber}`;
    return {
      view: "project",
      projectId: "prj_00000001",
      observedAt,
      project: {
        id: "prj_00000001",
        name: marker,
        kind: "coding",
        description: null,
        agentPrompt: null,
      },
      agents: { items: [], nextCursor: null, hasMore: false },
      chats: { items: [], nextCursor: null, hasMore: false },
    };
  }

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body);
        assert.equal(parsed.version, 2);
        assert.equal(parsed.call.type, "observe");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            requestId: `req_${observeNumber + 1}`.padEnd(12, "0"),
            data: observeResponse(),
          }),
        );
      } catch (error) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, requestId: "req_error000", error: String(error) }));
      }
    });
  });
  cleanups.push(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const remote = {
    endpoint: `http://127.0.0.1:${address.port}/api/remote/agent`,
    secret: randomBytes(32).toString("base64url"),
    projectId: "prj_00000001",
  };

  const profile = {
    id: "cfg_00000000-0000-4000-8000-000000000000",
    name: "Stage2 fixture agent",
    persona: "Fixture persona.",
    description: "Fixture chat-side agent",
    jobTitle: "Observer",
    harness: "pi",
    model: fixture.model("status"),
    updatedAt: "2026-10-24T00:00:00.000Z",
  };

  function startRunner(projectName: string, sessionFile?: string, sessionId = randomUUID()) {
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
            let fixtureDetail = "";
            try {
              fixture.assertHealthy();
            } catch (error) {
              fixtureDetail = `\nfixture: ${error instanceof Error ? error.message : String(error)}`;
            }
            return finish(
              new Error(`${label}: ${JSON.stringify(failure)}${fixtureDetail} ${stderr}`),
            );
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
    const open = {
      type: "open",
      side: "chat",
      id: "run_00000001",
      instanceId: "ins_00000001",
      sessionId,
      sessionDirectory: join(directory, "sessions"),
      ...(sessionFile ? { sessionFile } : {}),
      cwd: directory,
      agentDir: fixture.agentDir,
      profileDir: fixture.profileDir,
      providerDir: fixture.profileDir,
      extensionPath: join(root, "pi/sprout-extension.ts"),
      purpose: "assistant",
      situation: { kind: "assistant" },
      projectContext: { kind: "coding" },
      chatSide: {
        assistantDm: true,
        project: {
          id: "prj_00000001",
          name: projectName,
          kind: "coding",
          description: "Fixture project description",
          agentPrompt: "Fixture project prompt",
        },
        agent: {
          id: profile.id,
          name: profile.name,
          jobTitle: profile.jobTitle,
          description: profile.description,
          persona: profile.persona,
        },
      },
      resources: { kind: "disabled" },
      memory: { state: "disabled" },
      profile,
      remote,
    };
    return { child, send, open, waitFor };
  }

  const beforeAll = fixture.receivedRequests().length;
  const runner = startRunner("Project Alpha");
  runner.send(runner.open);
  const ready = await runner.waitFor("ready", "initial open");
  const sessionFile: string = ready.snapshot.sessionFile ?? ready.snapshot.sessionPath;
  assert(sessionFile, "ready snapshot exposes session file");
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

  const label1 = "TURN_ONE_LABEL";
  fixture.arm("status", {
    expectedUserPrefix: label1,
    steps: [
      { name: "sprout_observe", arguments: { view: "project" } },
      { name: "sprout_observe", arguments: { view: "project" } },
      { name: "sprout_observe", arguments: { view: "project" } },
    ],
    reply: "turn one done",
  });
  runner.send(promptCommand("run_00000002", label1));
  await runner.waitFor("settled", "turn one");
  fixture.assertDrained();
  const turnOneRequests = fixture.receivedRequests().slice(beforeAll);
  assert.equal(turnOneRequests.length, 4, "three tool steps produce four model requests");
  const textContent = (content: any): string =>
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((part) => (typeof part === "string" ? part : (part.text ?? ""))).join("")
        : "";
  // Request 1 has no observe result; request 2 and 3 carry result 1 full; request 4 carries it stale.
  const messagesAt = (index: number) => turnOneRequests[index].messages as any[];
  const toolResultsAt = (index: number) =>
    messagesAt(index).filter((message) => message.role === "tool");
  assert.equal(toolResultsAt(1).length, 1);
  assert(JSON.stringify(toolResultsAt(1)[0].content).includes("FULL_OBSERVE_MARKER_1"));
  assert.equal(toolResultsAt(2).length, 2);
  assert(JSON.stringify(toolResultsAt(2)[0].content).includes("FULL_OBSERVE_MARKER_1"));
  assert(JSON.stringify(toolResultsAt(2)[1].content).includes("FULL_OBSERVE_MARKER_2"));
  assert.equal(toolResultsAt(3).length, 3);
  assert.equal(
    textContent(toolResultsAt(3)[0].content),
    OBSERVE_STALE_TEXT,
    "third carrying request is stale",
  );
  assert(JSON.stringify(toolResultsAt(3)[1].content).includes("FULL_OBSERVE_MARKER_2"));
  assert(JSON.stringify(toolResultsAt(3)[2].content).includes("FULL_OBSERVE_MARKER_3"));

  const markerBeforeRequery = fixture.receivedRequests().length;
  fixture.arm("status", {
    expectedUserPrefix: "TURN_TWO_LABEL",
    steps: [{ name: "sprout_observe", arguments: { view: "project" } }],
    reply: "turn two done",
  });
  runner.send(promptCommand("run_00000003", "TURN_TWO_LABEL"));
  await runner.waitFor("settled", "turn two");
  fixture.assertDrained();
  const turnTwoRequests = fixture.receivedRequests().slice(markerBeforeRequery);
  assert.equal(turnTwoRequests.length, 2);
  const turnTwoResults = turnTwoRequests[1].messages.filter(
    (message: any) => message.role === "tool" && message.tool_call_id,
  ) as any[];
  assert.equal(turnTwoResults.length, 4);
  assert.equal(textContent(turnTwoResults[0].content), OBSERVE_STALE_TEXT);
  assert.equal(textContent(turnTwoResults[1].content), OBSERVE_STALE_TEXT);
  assert.equal(textContent(turnTwoResults[2].content), OBSERVE_STALE_TEXT);
  assert(JSON.stringify(turnTwoResults[3].content).includes("FULL_OBSERVE_MARKER_4"));
  assert(
    String(
      turnTwoRequests[1].messages.find((message: any) => message.role === "system")!.content,
    ).includes("Project Alpha"),
  );

  const rawSessionText = readFileSync(sessionFile, "utf8");
  assert(rawSessionText.includes("FULL_OBSERVE_MARKER_1"), "raw session keeps original result");
  assert(rawSessionText.includes("FULL_OBSERVE_MARKER_4"), "raw session keeps requery result");

  runner.send({ type: "close", id: "run_00000001" });
  await once(runner.child, "exit");

  const markerAfterRestart = fixture.receivedRequests().length;
  const restarted = startRunner("Project Beta", sessionFile, runner.open.sessionId);
  restarted.send(restarted.open);
  await restarted.waitFor("ready", "restart open");
  fixture.arm("status", {
    expectedUserPrefix: "TURN_THREE_LABEL",
    steps: [],
    reply: "turn three done",
  });
  restarted.send(promptCommand("run_00000004", "TURN_THREE_LABEL"));
  await restarted.waitFor("settled", "turn three");
  fixture.assertDrained();
  const restartRequests = fixture.receivedRequests().slice(markerAfterRestart);
  assert.equal(restartRequests.length, 1);
  const restartedSystem = restartRequests[0].messages.find(
    (message: any) => message.role === "system",
  )!.content as string;
  assert(
    restartedSystem.includes("Project Alpha"),
    "persisted system prompt survives restart with changed config",
  );
  assert(restartedSystem.includes("prj_00000001"));
  assert(!restartedSystem.includes("Project Beta"));
  assert(!restartedSystem.includes("成员名单"));
  const restartObserveResults = restartRequests[0].messages.filter(
    (message: any) => message.role === "tool",
  ) as any[];
  assert.equal(
    textContent(restartObserveResults[0].content),
    OBSERVE_STALE_TEXT,
    "persisted exhausted result 1 is stale after restart",
  );
  assert.equal(
    textContent(restartObserveResults[1].content),
    OBSERVE_STALE_TEXT,
    "persisted exhausted result 2 is stale after restart",
  );
  assert.equal(
    textContent(restartObserveResults[2].content),
    OBSERVE_STALE_TEXT,
    "persisted exhausted result 3 is stale after restart",
  );
  assert(
    JSON.stringify(restartObserveResults[3].content).includes("FULL_OBSERVE_MARKER_4"),
    "result 4 is still on its second carrying request after restart",
  );
  const toolNames = restartRequests[0].tools.map((tool: any) => tool.function.name);
  assert(toolNames.includes("sprout_observe"));
  assert(toolNames.includes("sprout_watch"));
  assert(toolNames.includes("sprout_dispatch"));
  assert(toolNames.includes("sprout_load_skill"));
  assert(!toolNames.includes("sprout_assistant_brain"));
  assert(!toolNames.includes("sprout_propose"));
  assert(!toolNames.includes("sprout_approve"));
  restarted.send({ type: "close", id: "run_00000001" });
  await once(restarted.child, "exit");

  // Real fork: the session file keeps sibling branch A entries (where result 1 was
  // already exposed twice), while branch B is created from result 1 itself.
  // Restarting on branch B must count only entries on the active branch.
  const { sdkRoot } = await import(
    new URL("../../scripts/pi-host-skills.mjs", import.meta.url).href
  );
  const sdk = await import(pathToFileURL(join(sdkRoot(fixture.agentDir), "dist", "index.js")).href);
  const forkManager = sdk.SessionManager.open(sessionFile, join(directory, "sessions"), directory);
  const forkResult = forkManager.getBranch().find((entry: any) => {
    if (entry.type !== "message" || entry.message?.role !== "toolResult") return false;
    return JSON.stringify(entry.message.content ?? "").includes("FULL_OBSERVE_MARKER_1");
  });
  assert(forkResult, "original branch contains observe result 1");
  const totalExposureEntries = forkManager
    .getEntries()
    .filter(
      (entry: any) => entry.type === "custom" && entry.customType === "sprout_observe_exposure",
    ).length;
  assert(totalExposureEntries > 1, "sibling branch A already recorded exposures");
  forkManager.branch(forkResult.id);
  forkManager.appendCustomEntry("sprout_test_branch_marker", { version: 1 });

  const forkMarker = fixture.receivedRequests().length;
  const forked = startRunner("Project Alpha", sessionFile, restarted.open.sessionId);
  forked.send(forked.open);
  await forked.waitFor("ready", "fork open");
  fixture.arm("status", {
    expectedUserPrefix: "TURN_FORK_LABEL",
    isolated: true,
    steps: [],
    reply: "fork done",
  });
  forked.send(promptCommand("run_00000005", "TURN_FORK_LABEL"));
  await forked.waitFor("settled", "fork turn");
  fixture.assertDrained();
  const forkRequests = fixture.receivedRequests().slice(forkMarker);
  assert.equal(forkRequests.length, 1);
  const forkToolResults = forkRequests[0].messages.filter(
    (message: any) => message.role === "tool",
  ) as any[];
  assert.equal(forkToolResults.length, 1);
  assert(
    JSON.stringify(forkToolResults[0].content).includes("FULL_OBSERVE_MARKER_1"),
    "branch B first carrying request keeps result 1 full despite sibling branch exposures",
  );
  assert.notEqual(textContent(forkToolResults[0].content), OBSERVE_STALE_TEXT);
  forked.send({ type: "close", id: "run_00000001" });
  await once(forked.child, "exit");

  async function surfaceTools(label: string, overrides: Record<string, any>) {
    const before = fixture.receivedRequests().length;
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
    let buffer = "";
    const events: Record<string, any>[] = [];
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
    });
    const wait = (type: string) =>
      new Promise<Record<string, any>>((done, reject) => {
        const deadline = Date.now() + 15000;
        const poll = () => {
          const failure = events.find((event) => event.type === "failure");
          if (failure) {
            try {
              fixture.assertHealthy();
            } catch (error) {
              return reject(error);
            }
            return reject(new Error(`${label}: ${JSON.stringify(failure)}`));
          }
          const event = events.find((entry) => entry.type === type);
          if (event) return done(event);
          if (Date.now() > deadline) return reject(new Error(`${label}: timeout ${type}`));
          setTimeout(poll, 10);
        };
        poll();
      });
    const runId = `run_${(0x100 + surfaceTools.counter).toString(16).padStart(8, "0")}`;
    const promptId = `run_${(0x200 + surfaceTools.counter).toString(16).padStart(8, "0")}`;
    surfaceTools.counter += 1;
    child.stdin.write(
      `${JSON.stringify({
        ...restarted.open,
        ...overrides,
        id: runId,
        sessionFile: undefined,
        sessionId: randomUUID(),
      })}\n`,
    );
    await wait("ready");
    fixture.arm("status", {
      expectedUserPrefix: label,
      steps: [],
      reply: `${label} done`,
      isolated: true,
    });
    child.stdin.write(
      `${JSON.stringify({
        type: "prompt",
        id: promptId,
        messageId: `message-${promptId}`,
        text: label,
        turnContext: {
          runId: promptId,
          serializedText: label,
          contentHash: createHash("sha256").update(label).digest("hex"),
        },
      })}\n`,
    );
    await wait("settled");
    const request = fixture.receivedRequests().slice(before)[0];
    child.stdin.write(`${JSON.stringify({ type: "close", id: runId })}\n`);
    await once(child, "exit");
    return request;
  }
  const surfaceToolNames = (request: any) =>
    request.tools.map((tool: any) => tool.function.name) as string[];
  surfaceTools.counter = 0;
  const workingTools = surfaceToolNames(
    await surfaceTools("SURFACE_WORKING", {
      side: "working",
      purpose: "worker",
      situation: { kind: "dm_worker" },
      profile: { ...profile, purpose: "worker" },
      chatSide: undefined,
    }),
  );
  assert(!workingTools.includes("sprout_observe"));
  assert(!workingTools.includes("sprout_watch"));
  assert(!workingTools.includes("sprout_dispatch"));
  assert(!workingTools.includes("sprout_load_skill"));
  assert(workingTools.includes("sprout_status"));
  assert(workingTools.includes("sprout_remote_shell"));
  const genericDmTools = surfaceToolNames(
    await surfaceTools("SURFACE_GENERIC_DM", {
      chatSide: { ...restarted.open.chatSide, assistantDm: false },
    }),
  );
  assert(genericDmTools.includes("sprout_observe"));
  assert(!genericDmTools.includes("sprout_watch"));
  assert(!genericDmTools.includes("sprout_dispatch"));
  assert(!genericDmTools.includes("sprout_assistant_brain"));
  const crewTools = surfaceToolNames(
    await surfaceTools("SURFACE_CREW", {
      chatSide: { ...restarted.open.chatSide, assistantDm: false },
    }),
  );
  assert(crewTools.includes("sprout_observe"));
  assert(!crewTools.includes("sprout_watch"));

  const writeChatSkill = (name: string, description: string, body: string, hidden: boolean) => {
    const dir = join(directory, "chat-side-skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${description}\n${hidden ? "disable-model-invocation: true\n" : ""}---\n${body}\n`,
    );
    return dir;
  };
  const visibleSkillDir = writeChatSkill(
    "visible-chat-skill",
    "VISIBLE_CHAT_DESCRIPTION",
    "VISIBLE_CHAT_BODY",
    false,
  );
  const hiddenSkillDir = writeChatSkill(
    "hidden-chat-skill",
    "HIDDEN_CHAT_DESCRIPTION",
    "HIDDEN_CHAT_BODY",
    true,
  );
  const skillRequest = await surfaceTools("SURFACE_CHAT_SKILLS", {
    resources: {
      kind: "enabled",
      skillPaths: [visibleSkillDir, hiddenSkillDir],
      promptPaths: [],
    },
  });
  const skillTools = surfaceToolNames(skillRequest);
  assert(skillTools.includes("sprout_load_skill"));
  const skillSystem = skillRequest.messages.find((message: any) => message.role === "system")!
    .content as string;
  assert(skillSystem.includes("visible-chat-skill"));
  assert(skillSystem.includes("VISIBLE_CHAT_DESCRIPTION"));
  assert(skillSystem.includes("sprout_load_skill"));
  assert(!skillSystem.includes("hidden-chat-skill"));
  assert(!skillSystem.includes("HIDDEN_CHAT_DESCRIPTION"));
  assert(!skillSystem.includes(visibleSkillDir));
  assert(!skillSystem.includes("SKILL.md"));
}

try {
  await main();
  console.log("chat-side stage 2 real runner PASS");
} finally {
  const active = [...children];
  for (const child of active) {
    try {
      if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  }
  await Promise.all(
    active.map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          const timer = setTimeout(resolve, 2000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        }),
    ),
  );
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup();
    } catch {}
  }
}
