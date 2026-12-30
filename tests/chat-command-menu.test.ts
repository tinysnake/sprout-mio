import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vite-plus/test";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

it("chat command menu commands behave through real SQLite, fake clock and protocol stub", async () => {
  const directory = mkdtempSync(join(tmpdir(), "sprout-chat-command-test-"));
  directories.push(directory);
  const stub = join(directory, "chat-command-runner.mjs");
  writeFileSync(
    stub,
    `#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
let coverage = { entryId: null, at: null, line: null };
for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line);
  if (command.type === "open") {
    if (command.sessionFile) {
      const rows = readFileSync(command.sessionFile, "utf8").trim().split("\\n");
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        const entry = JSON.parse(rows[index]);
        if (entry.type === "message") {
          coverage = { entryId: entry.id, at: Date.parse(entry.timestamp), line: index + 1 };
          break;
        }
      }
    }
    emit({
      type: "ready",
      id: command.id,
      snapshot: {
        model: "fixture",
        provider: "fixture",
        thinking: "off",
        tools: [],
        extensions: [],
        sessionId: command.sessionId,
        sessionFile: command.sessionFile,
        cwd: command.cwd,
        sdkVersion: "fixture",
        profile: command.profile,
      },
    });
  } else if (command.type === "summarize") {
    emit({ type: "summary_requested", id: command.id });
    const text = JSON.stringify({
      detailed: "当前进度：通过协议桩压缩\\n下一步：交接",
      brief: "结论：完成\\n位置：src/server/chat-command-scheduler.ts:1",
    });
    emit({
      type: "summary_result",
      id: command.id,
      ok: true,
      text,
      coverage,
    });
  } else if (command.type === "close") {
    process.exit(0);
  }
}
`,
    { mode: 0o755 },
  );
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--import", "tsx", resolve("tests/fixtures/chat-command-menu.ts")],
    {
      env: {
        ...process.env,
        NODE_ENV: "test",
        DATABASE_URL: join(directory, "commands.sqlite"),
        SPROUT_PI_RUNNER: stub,
        SPROUT_PI_ENABLED: "false",
        SPROUT_PI_DATA_DIR: join(directory, "pi"),
      },
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  expect(stdout).toContain("PASS chat command menu fixture");
});
