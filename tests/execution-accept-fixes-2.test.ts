import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";

test("acceptance fixes 2 hold on real SQLite and real subprocesses", () => {
  const directory = mkdtempSync(join(tmpdir(), "p4c-accept-fixes-2-"));
  try {
    const child = spawnSync(
      process.execPath,
      ["--import", "tsx", "tests/fixtures/execution-accept-fixes-2.ts"],
      {
        env: {
          ...process.env,
          DATABASE_URL: join(directory, "accept2.sqlite"),
          NODE_ENV: "test",
          SPROUT_PI_ENABLED: "false",
          BETTER_AUTH_SECRET: randomBytes(32).toString("base64url"),
          NO_PROXY: "localhost,127.0.0.1,::1",
          no_proxy: "localhost,127.0.0.1,::1",
          HTTP_PROXY: undefined,
          HTTPS_PROXY: undefined,
          http_proxy: undefined,
          https_proxy: undefined,
        },
        encoding: "utf8",
        timeout: 120000,
      },
    );
    if (child.status !== 0)
      throw new Error(`accept-fixes-2 fixture failed: ${child.stderr || child.stdout}`);
    expect(child.status).toBe(0);
    expect(child.stdout).toContain("execution-accept-fixes-2: PASS");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
