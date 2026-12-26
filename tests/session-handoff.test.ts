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

it("builds session handoff safely, switches lineage, and links wake usage idempotently", async () => {
  const directory = mkdtempSync(join(tmpdir(), "sprout-session-handoff-test-"));
  directories.push(directory);
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--import", "tsx", resolve("tests/fixtures/session-handoff.ts")],
    {
      env: {
        ...process.env,
        NODE_ENV: "test",
        DATABASE_URL: join(directory, "handoff.sqlite"),
      },
      timeout: 60000,
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  expect(stdout).toContain("PASS session handoff domain");
}, 70000);
