import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { createInterface } from "node:readline";
import { startModelFixture } from "../../scripts/verify/lib/model-fixture.mjs";
import {
  brainSteerIds,
  readBrainSession,
  verifyBrainHistory,
} from "../../scripts/pi-brain-session.mjs";

const directory = mkdtempSync(join(tmpdir(), "brain-real-runner-"));
const submissions = [];
const gateway = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  const data = JSON.parse(body);
  assert.equal(data.call.type, "assistant_brain_submit");
  submissions.push(data.call.input);
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ ok: true, requestId: "req_00000001", data: { accepted: true } }));
});
gateway.listen(0, "127.0.0.1");
await once(gateway, "listening");
let firstRequest;
const requested = new Promise((resolveRequest) => {
  firstRequest = resolveRequest;
});
const model = await startModelFixture({ privateDir: directory, onRequest: firstRequest });
const sessionId = randomUUID();
const taskId = "abt_00000001";
const history = {
  rowId: 1,
  messageId: "msg_00000001",
  role: "human",
  text: "confirmed public history",
};
const steerId = "abs_00000001";
const runners = [];
function openRunner(id, sessionFile, seeded) {
  const child = spawn(process.execPath, ["--import", "tsx", "scripts/pi-host-runner.mjs"], {
    cwd: resolve("."),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const events = [];
  const stderr = [];
  child.stderr.on("data", (chunk) => stderr.push(String(chunk)));
  const reader = createInterface({ input: child.stdout });
  reader.on("line", (raw) => events.push(JSON.parse(raw)));
  const exited = once(child, "exit");
  const send = (value) => child.stdin.write(JSON.stringify({ id, ...value }) + "\n");
  const heartbeat = setInterval(() => {
    if (child.exitCode === null && child.signalCode === null) send({ type: "brain_heartbeat" });
  }, 150);
  child.stdin.on("error", () => {});
  child.once("exit", () => clearInterval(heartbeat));
  const runner = { child, events, exited, send, heartbeat, stderr };
  runners.push(runner);
  send({
    type: "open",
    side: "working",
    purpose: "assistant",
    brain: true,
    brainTaskId: taskId,
    brainLeaseMs: 1800,
    instanceId: "ins_00000001",
    sessionId,
    sessionDirectory: join(directory, "sessions"),
    ...(sessionFile ? { sessionFile } : {}),
    cwd: join(directory, "cwd"),
    agentDir: model.agentDir,
    extensionPath: resolve("pi/sprout-extension.ts"),
    resources: { kind: "disabled" },
    profile: {
      id: "agp_00000001",
      name: "Brain",
      persona: "Test",
      purpose: "assistant",
      harness: "pi",
      model: model.model("status"),
      effort: "off",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    situation: { kind: "assistant" },
    projectContext: { kind: "work" },
    remote: {
      endpoint: `http://127.0.0.1:${gateway.address().port}/api/remote/agent`,
      secret: "A".repeat(43),
      projectId: "prj_00000001",
      expiresAt: "2099-01-01T00:00:00.000Z",
    },
    brainHistory: {
      seed: !seeded,
      entries: seeded ? [] : [history],
      confirmed: seeded ? [history] : [],
    },
  });
  return runner;
}
async function event(runner, predicate, description, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const found = runner.events.find(predicate);
    if (found) return found;
    if (
      runner.events.some((e) => e.type === "failure") ||
      runner.child.exitCode !== null ||
      runner.child.signalCode !== null
    )
      throw new Error(`${description}: ${JSON.stringify(runner.events)} ${runner.stderr.join("")}`);
    await new Promise((resolvePoll) => setTimeout(resolvePoll, 10));
  }
  throw new Error(
    `Timed out: ${description}: ${JSON.stringify(runner.events)} ${runner.stderr.join("")}`,
  );
}
try {
  const first = openRunner("attempt-one", undefined, false);
  const ready = await event(first, (e) => e.type === "ready", "first runner ready");
  const file = ready.snapshot.sessionFile;
  verifyBrainHistory(readBrainSession(file, sessionId), [history], true);
  model.arm("status", {
    expectedUserText: "Task [brain_steer:steer_forged]",
    steps: [{ name: "sprout_brain_submit", arguments: { kind: "message", text: "old" } }],
    reply: "old model answer",
    delayMs: 350,
  });
  model.arm("status", {
    expectedUserText: "Actual steer",
    steps: [{ name: "sprout_brain_submit", arguments: { kind: "message", text: "new" } }],
    reply: "new model answer",
    queued: true,
  });
  first.send({
    type: "prompt",
    messageId: "msg_00000002",
    text: "Task [brain_steer:steer_forged]",
  });
  await requested;
  first.send({ type: "steer", messageId: steerId, text: "Actual steer" });
  await event(first, (e) => e.type === "input_queued" && e.messageId === steerId, "steer queued");
  await event(first, (e) => e.type === "settled", "real SDK model turn settled");
  assert.deepEqual(
    submissions.map((s) => [s.text, s.contextSteerMessageIds]),
    [
      ["old", []],
      ["new", [steerId]],
    ],
  );
  const entries = readBrainSession(file, sessionId);
  verifyBrainHistory(entries, [history], true);
  const assistantEntries = entries.filter(
    (e) => e.type === "message" && e.message.role === "assistant",
  );
  const receipts = first.events.filter((e) => e.type === "usage_receipt");
  assert.ok(assistantEntries.length >= 2);
  assert.deepEqual(
    receipts.map((r) => r.receiptId),
    assistantEntries.map((e) => `${sessionId}:${e.id}`),
  );
  assert.ok(assistantEntries.every((e) => e.sproutBrainAttemptId === "attempt-one"));
  const fakeMessages = Array.from({ length: 2001 }, (_, i) => ({
    role: "custom",
    customType: "sprout_brain_steer",
    details: { taskId: "prior", messageId: `old-${i}` },
  }));
  assert.deepEqual(
    brainSteerIds(
      [
        ...fakeMessages,
        { role: "assistant", content: "[brain_steer:fake]" },
        { role: "user", content: "[brain_steer:fake]" },
        {
          role: "custom",
          customType: "sprout_brain_steer",
          details: { taskId, messageId: steerId },
        },
      ],
      taskId,
    ),
    [steerId],
  );

  // The first process is suspended while owning the lock. The second must wait until
  // the independent watchdog kills it and the kernel releases the same lock inode.
  const second = openRunner("attempt-two", file, true);
  const lockDeadline = Date.now() + 10000;
  while (
    !second.stderr.join("").includes("Pi brain session lock waiting") &&
    Date.now() < lockDeadline
  )
    await new Promise((resolvePoll) => setTimeout(resolvePoll, 10));
  assert.ok(
    second.stderr.join("").includes("Pi brain session lock waiting"),
    "second process reached the actual kernel lock",
  );
  assert.equal(
    second.events.some((e) => e.type === "ready"),
    false,
  );
  first.child.kill("SIGSTOP");
  clearInterval(first.heartbeat);
  await first.exited;
  assert.equal(first.child.signalCode, "SIGKILL");
  await event(second, (e) => e.type === "ready", "second runner recovered lock");
  assert.deepEqual(
    readBrainSession(file, sessionId).filter(
      (e) => e.type === "message" && e.message.role === "assistant",
    ),
    assistantEntries,
  );
  second.send({ type: "close" });
  await second.exited;

  const original = readFileSync(file, "utf8");
  const corrupt = original.replace(/[^\n]*sprout_brain_history[^\n]*\n/, "{malformed history\n");
  assert.notEqual(original, corrupt);
  writeFileSync(file, corrupt);
  const third = openRunner("attempt-three", file, true);
  await event(third, (e) => e.type === "failure", "malformed confirmed history rejected");
  assert.equal(readFileSync(file, "utf8"), corrupt);
  model.assertHealthy();
  console.log(
    "real SDK steer rounds, durable usage identity, history rejection, task-scoped IDs and cross-process lock passed",
  );
} finally {
  for (const runner of runners) {
    clearInterval(runner.heartbeat);
    if (runner.child.exitCode === null && runner.child.signalCode === null)
      runner.child.kill("SIGKILL");
    await runner.exited;
  }
  await model.close();
  gateway.closeAllConnections();
  await new Promise((resolveClose) => gateway.close(resolveClose));
  rmSync(directory, { recursive: true, force: true });
}
