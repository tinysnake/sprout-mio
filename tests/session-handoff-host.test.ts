import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { expect, it } from "vite-plus/test";

it("switches host run to a new session with handoff, keeps input delivery once, links wake usage", async () => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--import", "tsx", resolve("tests/fixtures/session-handoff-host.ts")],
    { timeout: 120000, maxBuffer: 4 * 1024 * 1024 },
  );
  expect(stdout).toContain("session handoff host integration PASS");
}, 130000);
