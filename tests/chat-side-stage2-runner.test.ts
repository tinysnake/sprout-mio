import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { expect, it } from "vite-plus/test";

it("keeps chat-side prompt stable and expires observe results by model request in the real Pi runner", async () => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--import", "tsx", resolve("tests/fixtures/chat-side-stage2-runner.ts")],
    { timeout: 120000, maxBuffer: 1024 * 1024 },
  );
  expect(stdout).toContain("chat-side stage 2 real runner PASS");
}, 130000);
