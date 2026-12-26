import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { expect, it } from "vite-plus/test";

it("injects persisted handoff material into new real Pi sessions without replaying old inputs", async () => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--import", "tsx", resolve("tests/fixtures/session-handoff-runner.ts")],
    { timeout: 120000, maxBuffer: 4 * 1024 * 1024 },
  );
  expect(stdout).toContain("session handoff real runner PASS");
}, 130000);
