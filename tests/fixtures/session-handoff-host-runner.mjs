import { createInterface } from "node:readline";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const capture = process.env.SESSION_HANDOFF_HOST_WIRE;
const log = (value) => {
  if (!capture) return;
  appendFileSync(capture, `${JSON.stringify(value)}\n`);
};
const emit = (value) => {
  log(value);
  process.stdout.write(`${JSON.stringify(value)}\n`);
};
const report = (command) => ({
  turnIndex: 1,
  requestIndex: 1,
  assistantMessageId: null,
  provider: "fixture",
  model: "local-fixture",
  requestedAt: Number(command.turnContext?.capturedAt ?? 1),
  stopReason: "stop",
  inputTokens: 1000,
  outputTokens: 20,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  totalTokens: 1020,
  reasoningTokens: null,
  costInput: null,
  costOutput: null,
  costCacheRead: null,
  costCacheWrite: null,
  costTotal: null,
  costTotalFromProvider: null,
  costSource: "unknown",
});

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const command = JSON.parse(line);
  if (!command.type) continue;
  log({ kind: "command", command });
  if (command.type === "open") {
    const sessionFile = join(command.sessionDirectory, `${command.sessionId}.jsonl`);
    mkdirSync(dirname(sessionFile), { recursive: true });
    if (!existsSync(sessionFile))
      writeFileSync(
        sessionFile,
        `${JSON.stringify({ type: "session", id: command.sessionId, version: 3 })}\n`,
      );
    emit({
      type: "ready",
      id: command.id,
      snapshot: {
        provider: "fixture",
        model: "local-fixture",
        thinking: "off",
        tools: [],
        registeredTools: [],
        extensions: [],
        sessionId: command.sessionId,
        sessionFile,
        cwd: command.cwd,
        sdkVersion: "fixture",
        purpose: command.purpose ?? "worker",
        ...(command.side ? { side: command.side } : {}),
        ...(command.chatSide ? { chatSide: command.chatSide } : {}),
        ...(command.handoff ? { handoff: command.handoff } : {}),
        ...(command.profile ? { profile: command.profile } : {}),
        resourcesInput: command.resources,
      },
    });
  } else if (command.type === "prompt") {
    emit({ type: "input_delivered", id: command.id, messageId: command.messageId });
    if (command.text.includes("CONTEXT_OVERFLOW_TRIGGER")) {
      emit({
        type: "failure",
        id: command.id,
        code: "context_overflow",
        message: "模型上下文超过上限",
        stopReason: "error",
      });
      continue;
    }
    emit({ type: "request_usage", id: command.id, reports: [report(command)] });
    emit({
      type: "settled",
      id: command.id,
      text: "fixture reply",
      stopReason: "stop",
      usage: [report(command)],
    });
  } else if (command.type === "close") {
    process.exit(0);
  }
}
