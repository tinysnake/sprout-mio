import { execFileSync } from "node:child_process";
import { expect, it } from "vite-plus/test";

it("binds real SDK tool calls to their model turns and recovers the session lock after an orphan", () => {
  const output = execFileSync(
    process.execPath,
    ["--import", "tsx", "tests/fixtures/assistant-brain-real-runner.mjs"],
    {
      encoding: "utf8",
      timeout: 45_000,
    },
  );
  expect(output).toContain(
    "real SDK steer rounds, durable usage identity, history rejection, task-scoped IDs and cross-process lock passed",
  );
}, 50_000);
