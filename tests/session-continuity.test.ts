import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vite-plus/test";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

it("persists idle summary scheduling, summary outputs, lineage, usage and constraints", async () => {
  const directory = mkdtempSync(join(tmpdir(), "sprout-session-continuity-test-"));
  directories.push(directory);
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--import", "tsx", resolve("tests/fixtures/session-continuity.ts")],
    {
      env: {
        ...process.env,
        NODE_ENV: "test",
        DATABASE_URL: join(directory, "continuity.sqlite"),
      },
      timeout: 60000,
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  expect(stdout).toContain("PASS session continuity behavior");
});
