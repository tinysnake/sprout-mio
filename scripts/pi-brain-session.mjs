import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

const sessionEntryTypes = new Set([
  "message",
  "thinking_level_change",
  "model_change",
  "usage",
  "compaction",
  "branch_summary",
  "custom",
  "custom_message",
  "context_edit",
  "label",
  "session_info",
]);

export function readBrainSession(file, sessionId) {
  const raw = readFileSync(file, "utf8");
  if (!raw.endsWith("\n")) throw new Error("Incomplete Pi session JSONL");
  const [header, ...entries] = raw
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  if (
    header?.type !== "session" ||
    header.id !== sessionId ||
    header.version !== 3 ||
    typeof header.timestamp !== "string" ||
    typeof header.cwd !== "string"
  )
    throw new Error("Invalid Pi session header");
  const ids = new Set();
  let previousId = null;
  for (const entry of entries) {
    if (
      !entry ||
      !sessionEntryTypes.has(entry.type) ||
      typeof entry.id !== "string" ||
      !entry.id ||
      ids.has(entry.id) ||
      typeof entry.timestamp !== "string" ||
      entry.parentId !== previousId
    )
      throw new Error("Invalid Pi session entry identity or parent");
    if (entry.type === "message" && (!entry.message || typeof entry.message.role !== "string"))
      throw new Error("Invalid Pi session message");
    if (
      (entry.type === "custom" || entry.type === "custom_message") &&
      typeof entry.customType !== "string"
    )
      throw new Error("Invalid Pi session custom entry");
    if (
      entry.type === "custom_message" &&
      ((typeof entry.content !== "string" && !Array.isArray(entry.content)) ||
        typeof entry.display !== "boolean")
    )
      throw new Error("Invalid Pi session custom message");
    ids.add(entry.id);
    previousId = entry.id;
  }
  return entries;
}

export function verifyBrainHistory(entries, required, seeded) {
  if (seeded && !entries.some((e) => e.type === "custom" && e.customType === "sprout_brain_seed"))
    throw new Error("Missing Pi brain seed");
  const history = new Map();
  for (const entry of entries) {
    if (entry.type !== "custom_message" || entry.customType !== "sprout_brain_history") continue;
    const id = entry.details?.messageId;
    if (typeof id !== "string" || history.has(id))
      throw new Error("Invalid or duplicate Pi brain history identity");
    history.set(id, entry);
  }
  for (const item of required) {
    const entry = history.get(item.messageId);
    const speaker = item.role === "human" ? "Human" : "助理";
    if (
      !entry ||
      entry.details.role !== item.role ||
      entry.content !== `[公开 DM 历史 · ${speaker} · ${item.messageId}]\n${item.text}`
    )
      throw new Error(`Missing or inconsistent confirmed Pi history ${item.messageId}`);
  }
}

export function persistBrainSessionSnapshot(manager, file) {
  const body = `${[manager.getHeader(), ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n")}\n`;
  const temp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeFileSync(fd, body);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
    const directory = openSync(dirname(file), "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
    manager.flushed = true;
  } finally {
    rmSync(temp, { force: true });
  }
}

export function brainSteerIds(messages, taskId) {
  return [
    ...new Set(
      messages
        .filter(
          (m) =>
            m.role === "custom" &&
            m.customType === "sprout_brain_steer" &&
            m.details?.taskId === taskId &&
            typeof m.details?.messageId === "string",
        )
        .map((m) => m.details.messageId),
    ),
  ];
}
