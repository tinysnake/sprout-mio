import { afterEach, describe, expect, it } from "vite-plus/test";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  hostPosixWorkerUnsupported,
  posixWorkerSkipLines,
} from "../scripts/verify/lib/host-posix-worker.mjs";
import { RETIRED_GATES, SUITE_PLAN, fitsResources } from "../scripts/verify/lib/suite-plan.mjs";
import {
  LOADED_BYPASS_ENV,
  MACHINE_STATE_ENV,
  loadedMachine,
  machineState,
  unfitMachine,
  unfitReason,
} from "../scripts/verify/lib/machine.mjs";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const temporaryRoots: string[] = [];

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), "verify-runner-"));
  temporaryRoots.push(root);
  mkdirSync(join(root, "scripts", "verify", "lib"), { recursive: true });
  for (const name of [
    "host-posix-worker.mjs",
    "host-pi-sdk.mjs",
    "machine.mjs",
    "native-lanes.mjs",
    "process-signals.mjs",
    "spend.mjs",
    "suite-plan.mjs",
  ])
    copyFileSync(
      join(repositoryRoot, "scripts/verify/lib", name),
      join(root, "scripts/verify/lib", name),
    );
  writeFileSync(
    join(root, "scripts/verify/prepare.mjs"),
    `
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const kind = process.argv[2];
const context = JSON.parse(readFileSync(process.env.SPROUT_VERIFY_RUN_DIR + '/context.json'));
if (context.ownerPid !== process.ppid || context.root !== process.cwd()) process.exit(21);
appendFileSync('preparation.log', kind + ':' + process.env.SPROUT_VERIFY_PREPARED_ONLY + '\\n');
if (existsSync('fail-preparation') && readFileSync('fail-preparation', 'utf8') === kind) process.exit(19);
`,
  );
  copyFileSync(
    join(repositoryRoot, "scripts", "verify", "runner.mjs"),
    join(root, "scripts", "verify", "runner.mjs"),
  );
  copyFileSync(join(repositoryRoot, "scripts", "verify.sh"), join(root, "scripts", "verify.sh"));

  return {
    root,
    writeScript(id: string, body: string) {
      writeFileSync(join(root, "scripts", "verify", `${id}.sh`), body);
    },
    writeDatabase(unit: string) {
      const directory = join(root, ".verify", unit);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "verification.sqlite"), `database ${unit}`);
    },
    run(args: string[], environment: Record<string, string> = {}) {
      return spawnSync("bash", ["scripts/verify.sh", ...args], {
        cwd: root,
        encoding: "utf8",
        timeout: 30_000,
        env: machineGuardEnvironment(environment),
      });
    },
    runDirect(args: string[], environment: Record<string, string> = {}) {
      return spawnSync("node", ["scripts/verify/runner.mjs", ...args], {
        cwd: root,
        encoding: "utf8",
        timeout: 30_000,
        env: machineGuardEnvironment(environment),
      });
    },
    singleRunDirectory() {
      const runs = readdirSync(join(root, ".verify", "runs"));
      expect(runs).toHaveLength(1);
      return join(root, ".verify", "runs", runs[0]);
    },
    runsDirectoryExists() {
      return existsSync(join(root, ".verify", "runs"));
    },
  };
}

function stubUnsupportedWorkerGuard(fixture: ReturnType<typeof makeFixture>) {
  writeFileSync(
    join(fixture.root, "scripts/verify/lib/host-posix-worker.mjs"),
    `export function hostPosixWorkerUnsupported(gate) { return gate === "t-machine-worker"; }\nif (process.argv[1]?.endsWith("host-posix-worker.mjs")) process.exit(77);\n`,
  );
}

// 夹具里的 runner 行为不该随本机负载变成 BLOCKED：默认绕过负载判定，要验证该判定时显式覆盖。
function machineGuardEnvironment(environment: Record<string, string>) {
  return {
    ...process.env,
    SPROUT_VERIFY_TARGET: "all",
    [LOADED_BYPASS_ENV]: "1",
    ...environment,
  };
}

function markerLines(root: string) {
  const marker = join(root, "marker.log");
  if (!existsSync(marker)) return [];
  return readFileSync(marker, "utf8").trim().split("\n").filter(Boolean);
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("timed out waiting for condition");
}

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("POSIX Worker gate guard", () => {
  it("runs on macOS and Linux and skips only non-POSIX hosts for listed gates", () => {
    for (const platform of ["darwin", "linux"] as const) {
      expect(hostPosixWorkerUnsupported("t-machine-worker", platform)).toBe(false);
    }
    expect(hostPosixWorkerUnsupported("t-machine-worker", "win32")).toBe(true);
    expect(hostPosixWorkerUnsupported("e-project", "win32")).toBe(false);
    expect(posixWorkerSkipLines("t-machine-worker", "win32").join("\n")).toContain(
      "需要真实 POSIX Worker",
    );
  });
});

describe("verify runner", () => {
  it("runs the full unit suite before admitting other gates", async () => {
    const fixture = makeFixture();
    writeFileSync(
      join(fixture.root, "scripts/verify/sandbox.mjs"),
      `import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
const result = spawnSync('bash', [args[args.indexOf('--') + 1]], { stdio: 'inherit' });
process.exit(result.status ?? 1);
`,
    );
    fixture.writeScript(
      "b-tooling",
      "echo b:start >> marker.log\nwhile [ ! -f release-b ]; do sleep 0.05; done\necho b:end >> marker.log",
    );
    fixture.writeScript("al-execution-exit-custody", "echo al >> marker.log");
    fixture.writeScript("e-project", "echo e >> marker.log");
    const child = spawn("node", ["scripts/verify/runner.mjs"], {
      cwd: fixture.root,
      env: machineGuardEnvironment({}),
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    const completed = new Promise<number | null>((resolve) => child.on("close", resolve));
    try {
      await waitFor(() => markerLines(fixture.root).includes("b:start"));
      expect(markerLines(fixture.root)).toEqual(["b:start"]);
    } finally {
      writeFileSync(join(fixture.root, "release-b"), "1");
      expect(await completed, stderr).toBe(0);
    }
    expect(markerLines(fixture.root).slice(0, 2)).toEqual(["b:start", "b:end"]);
    expect(markerLines(fixture.root).slice(2).sort()).toEqual(["al", "e"]);
  });

  it("requires an explicit selection before a manual live gate can run", () => {
    const fixture = makeFixture();
    fixture.writeScript("e-project", "echo fixture >> marker.log\n");
    fixture.writeScript("p8d-windows-worker", "echo paid-live >> marker.log\n");
    const routine = fixture.run([]);
    expect(routine.status, routine.stderr).toBe(0);
    expect(markerLines(fixture.root)).toEqual(["fixture"]);
    const explicit = fixture.run(["--only", "p8d-windows-worker"]);
    expect(explicit.status, explicit.stderr).toBe(0);
    expect(markerLines(fixture.root)).toEqual(["fixture", "paid-live"]);
  });

  it("declares an admissible resource plan for every current gate", () => {
    const ids = readdirSync(join(repositoryRoot, "scripts/verify"))
      .filter((name) => name.endsWith(".sh"))
      .map((name) => name.slice(0, -3))
      .filter((name) => !RETIRED_GATES.includes(name))
      .sort();
    expect(Object.keys(SUITE_PLAN).sort()).toEqual(ids);
    for (const plan of Object.values(SUITE_PLAN))
      expect(fitsResources({}, plan.resources)).toBe(true);
  });

  it("按文件名字典序执行，失败后继续，并报告真实状态、耗时和日志", () => {
    const fixture = makeFixture();
    fixture.writeScript("a-first", 'echo "first out"\nsleep 0.02\n');
    fixture.writeScript("b-fail", 'echo "fail out"\necho "fail err" >&2\nsleep 0.12\nexit 3\n');
    fixture.writeScript("c-last", 'echo "last out"\nsleep 0.25\n');

    const result = fixture.run([]);
    const output = String(result.stdout);

    expect(result.status).toBe(1);
    expect(
      output
        .split("\n")
        .filter((line) => line.startsWith("RUN "))
        .map((line) => line.split(" ")[1]),
    ).toEqual(["a-first", "b-fail", "c-last"]);
    expect(output).toContain("PASS a-first");
    expect(output).toContain("FAIL b-fail");
    expect(output).toContain("PASS c-last");
    expect(output).toMatch(/Verification scripts=3 failed=1/);

    const summaryStart = output.indexOf("Slowest first");
    expect(summaryStart).toBeGreaterThanOrEqual(0);
    const summary = output.slice(summaryStart).split("\n");
    const slowest = summary
      .map((line) => line.match(/^\s+\d+ms (?:PASS|FAIL) (\S+)/))
      .filter((match): match is RegExpMatchArray => match !== null)
      .map((match) => match[1]);
    expect(slowest).toEqual(["c-last", "b-fail", "a-first"]);

    const runDirectory = fixture.singleRunDirectory();
    expect(output).toContain(
      join(".verify", "runs", runDirectory.split("/").at(-1)!, "report.json"),
    );
    const report = JSON.parse(readFileSync(join(runDirectory, "report.json"), "utf8"));

    expect(report.count).toBe(3);
    expect(report.failed).toBe(1);
    expect(report.outcomes.map((outcome: { id: string }) => outcome.id)).toEqual([
      "a-first",
      "b-fail",
      "c-last",
    ]);
    expect(report.outcomes.map((outcome: { status: string }) => outcome.status)).toEqual([
      "passed",
      "failed",
      "passed",
    ]);
    expect(report.outcomes[1].exitCode).toBe(3);
    expect(report.outcomes[0].signal).toBeNull();

    let totalScriptMs = 0;
    for (const outcome of report.outcomes) {
      expect(outcome.path).toBe(`scripts/verify/${outcome.id}.sh`);
      expect(Number.isInteger(outcome.durationMs)).toBe(true);
      expect(outcome.durationMs).toBeGreaterThanOrEqual(0);
      expect(Number.isNaN(Date.parse(outcome.startedAt))).toBe(false);
      expect(existsSync(outcome.logPath)).toBe(true);
      totalScriptMs += outcome.durationMs;
    }
    expect(readFileSync(report.outcomes[1].logPath, "utf8")).toContain("fail err");
    expect(report.durationMs).toBeGreaterThanOrEqual(totalScriptMs);
    expect(Date.parse(report.outcomes[2].startedAt)).toBeGreaterThanOrEqual(
      Date.parse(report.outcomes[1].startedAt),
    );
  });

  it.each([
    { target: "all", exitCode: 0 },
    { target: "local", exitCode: 0 },
    { target: "ci", exitCode: 1 },
  ])("退出 77 的门禁记为 skipped，$target 模式退出 $exitCode", ({ target, exitCode }) => {
    const fixture = makeFixture();
    fixture.writeScript("a-skip", 'echo "SKIP a-skip 缺少宿主托管 Pi SDK"\nexit 77\n');
    fixture.writeScript("b-pass", 'echo "ok"\n');

    const result = fixture.run([], { SPROUT_VERIFY_TARGET: target });
    const output = String(result.stdout);

    expect(result.status).toBe(exitCode);
    if (target === "ci")
      expect(result.stderr).toContain("FAIL CI requires every selected gate to pass");
    expect(output).toContain("SKIP a-skip");
    expect(output).toContain("SKIP a-skip 缺少宿主托管 Pi SDK");
    expect(output).toContain("PASS b-pass");
    expect(output).toMatch(/Verification scripts=2 failed=0 skipped=1/);

    const report = JSON.parse(
      readFileSync(join(fixture.singleRunDirectory(), "report.json"), "utf8"),
    );
    expect(report.count).toBe(2);
    expect(report.failed).toBe(0);
    expect(report.skipped).toBe(1);
    expect(report.passed).toBe(1);
    expect(report.outcomes.map((outcome: { status: string }) => outcome.status)).toEqual([
      "skipped",
      "passed",
    ]);
    expect(report.outcomes[0].exitCode).toBe(77);
  });

  it("非 POSIX 平台上直接运行 POSIX Worker 门禁的前缀，不准备产物也不进入 sandbox", () => {
    const fixture = makeFixture();
    stubUnsupportedWorkerGuard(fixture);
    fixture.writeScript(
      "t-machine-worker",
      "echo preamble >> marker.log\nnode scripts/verify/lib/host-posix-worker.mjs t-machine-worker || exit $?\necho after-guard >> marker.log\n",
    );
    writeFileSync(
      join(fixture.root, "scripts/verify/sandbox.mjs"),
      "import { writeFileSync } from 'node:fs';\nwriteFileSync('sandbox.invoked', '');\nprocess.exit(99);\n",
    );
    writeFileSync(join(fixture.root, "fail-preparation"), "install");

    const result = fixture.run(["--only=t-machine-worker"]);

    expect(result.status, result.stderr).toBe(0);
    expect(markerLines(fixture.root)).toEqual(["preamble"]);
    expect(existsSync(join(fixture.root, "preparation.log"))).toBe(false);
    expect(existsSync(join(fixture.root, "sandbox.invoked"))).toBe(false);
    const report = JSON.parse(
      readFileSync(join(fixture.singleRunDirectory(), "report.json"), "utf8"),
    );
    expect(report.preparation).toEqual([]);
    expect(report.outcomes).toHaveLength(1);
    expect(report.outcomes[0]).toMatchObject({
      id: "t-machine-worker",
      status: "skipped",
      exitCode: 77,
    });
  });

  it("准备阶段被中断时保留已完成的 POSIX Worker 跳过结果", async () => {
    const fixture = makeFixture();
    stubUnsupportedWorkerGuard(fixture);
    fixture.writeScript(
      "t-machine-worker",
      "node scripts/verify/lib/host-posix-worker.mjs t-machine-worker || exit $?\n",
    );
    fixture.writeScript("e-project", "echo should-not-run >> marker.log\n");
    writeFileSync(
      join(fixture.root, "scripts/verify/prepare.mjs"),
      "import { writeFileSync } from 'node:fs';\nwriteFileSync('prep.started', '');\nprocess.on('SIGTERM', () => process.exit(0));\nsetInterval(() => {}, 1000);\n",
    );
    const child = spawn(
      process.execPath,
      ["scripts/verify/runner.mjs", "--only=t-machine-worker,e-project"],
      { cwd: fixture.root, stdio: "ignore", env: machineGuardEnvironment({}) },
    );
    const completed = new Promise<number | null>((resolve) => child.once("exit", resolve));
    try {
      await waitFor(() => existsSync(join(fixture.root, "prep.started")));
      child.kill("SIGTERM");
      expect(await completed).toBe(143);
      const report = JSON.parse(
        readFileSync(join(fixture.singleRunDirectory(), "report.json"), "utf8"),
      );
      expect(report.interrupted).toEqual({ signal: "SIGTERM", exitCode: 143 });
      expect(
        report.outcomes.map((entry: { id: string; status: string; exitCode: number }) => [
          entry.id,
          entry.status,
          entry.exitCode,
        ]),
      ).toEqual([["t-machine-worker", "skipped", 77]]);
    } finally {
      child.kill("SIGTERM");
      await completed;
    }
  });

  it("报告记录运行机器的核数、内存与负载，供判红时区分假红", () => {
    const fixture = makeFixture();
    fixture.writeScript("a-pass", 'echo "ok"\n');

    fixture.run([]);
    const report = JSON.parse(
      readFileSync(join(fixture.singleRunDirectory(), "report.json"), "utf8"),
    );

    for (const state of [report.machine.start, report.machine.end]) {
      expect(state.cpus).toBeGreaterThan(0);
      expect(state.totalMemMB).toBeGreaterThan(0);
      expect(state.freeMemMB).toBeGreaterThanOrEqual(0);
      expect(state.load).toHaveLength(3);
      expect(state.load.every((value: number) => typeof value === "number")).toBe(true);
    }
  });

  it("--only 只运行精确选中的脚本，只清理选中目录的数据库", () => {
    const fixture = makeFixture();
    fixture.writeScript("a-first", "echo a-first >> marker.log\n");
    fixture.writeScript("b-second", "echo b-second >> marker.log\n");
    fixture.writeScript("c-third", "echo c-third >> marker.log\n");
    fixture.writeDatabase("a-first");
    fixture.writeDatabase("b-second");
    fixture.writeDatabase("c-third");

    const result = fixture.run(["--", "--only", "a-first,c-third"]);

    expect(result.status).toBe(0);
    expect(markerLines(fixture.root)).toEqual(["a-first", "c-third"]);
    expect(existsSync(join(fixture.root, ".verify", "a-first", "verification.sqlite"))).toBe(false);
    expect(existsSync(join(fixture.root, ".verify", "b-second", "verification.sqlite"))).toBe(true);
    expect(existsSync(join(fixture.root, ".verify", "c-third", "verification.sqlite"))).toBe(false);
  });

  it("非法选择在运行脚本和清理数据库之前被拒绝，help 无副作用", () => {
    const fixture = makeFixture();
    fixture.writeScript("a-first", "echo a-first >> marker.log\n");
    fixture.writeScript("b-second", "echo b-second >> marker.log\n");
    fixture.writeDatabase("a-first");
    fixture.writeDatabase("b-second");

    for (const args of [
      ["--only", "missing"],
      ["--only", "../a-first"],
      ["--only", ""],
      ["--only", "a-first,missing"],
      ["--only", "a-first,a-first"],
      ["--unknown"],
    ]) {
      const result = fixture.run(args);
      expect(result.status).not.toBe(0);
      expect(markerLines(fixture.root)).toEqual([]);
      expect(existsSync(join(fixture.root, ".verify", "a-first", "verification.sqlite"))).toBe(
        true,
      );
      expect(existsSync(join(fixture.root, ".verify", "b-second", "verification.sqlite"))).toBe(
        true,
      );
      expect(fixture.runsDirectoryExists()).toBe(false);
    }

    const help = fixture.run(["--help"]);
    expect(help.status).toBe(0);
    expect(String(help.stdout)).toContain("--only");
    expect(markerLines(fixture.root)).toEqual([]);
    expect(fixture.runsDirectoryExists()).toBe(false);
    expect(existsSync(join(fixture.root, ".verify", "a-first", "verification.sqlite"))).toBe(true);
  });

  it("prepares selected consumers and preserves runnable gates after preparation failure", () => {
    const fixture = makeFixture();
    for (const id of ["v-mcp-contracts", "e-project", "h-project-agents", "z-later"])
      fixture.writeScript(id, `echo ${id} >> marker.log\n`);
    const result = fixture.run(["--only=e-project,h-project-agents"]);
    expect(result.status).toBe(0);
    expect(markerLines(fixture.root).sort()).toEqual(["e-project", "h-project-agents"]);
    expect(readFileSync(join(fixture.root, "preparation.log"), "utf8")).toBe(
      "install:0\nserver:0\n",
    );
    rmSync(join(fixture.root, "marker.log"));
    writeFileSync(join(fixture.root, "fail-preparation"), "server");
    const failed = fixture.run(["--only=v-mcp-contracts,e-project,h-project-agents,z-later"]);
    expect(failed.status).toBe(1);
    expect(markerLines(fixture.root)).toEqual(["v-mcp-contracts", "z-later"]);
    const reports = readdirSync(join(fixture.root, ".verify/runs")).map((id) =>
      JSON.parse(readFileSync(join(fixture.root, ".verify/runs", id, "report.json"), "utf8")),
    );
    const report = reports.find((entry) => entry.failed === 2);
    expect(report.count).toBe(4);
    expect(
      Object.fromEntries(
        report.outcomes.map((entry: { id: string; exitCode: number | null }) => [
          entry.id,
          entry.exitCode,
        ]),
      ),
    ).toEqual({
      "v-mcp-contracts": 0,
      "e-project": null,
      "h-project-agents": null,
      "z-later": 0,
    });
    const failedConsumer = report.outcomes.find(
      (entry: { id: string }) => entry.id === "e-project",
    );
    expect(readFileSync(failedConsumer.logPath, "utf8")).toContain("exit=19");
  });

  it("runs gates whose own preparation succeeded when an unrelated producer fails", () => {
    const fixture = makeFixture();
    for (const id of ["e-project", "x2-mcp-extension"])
      fixture.writeScript(id, `echo ${id} >> marker.log\n`);
    writeFileSync(join(fixture.root, "fail-preparation"), "extension");
    const result = fixture.run([]);
    expect(result.status).toBe(1);
    expect(markerLines(fixture.root)).toEqual(["e-project"]);
    const report = JSON.parse(
      readFileSync(join(fixture.singleRunDirectory(), "report.json"), "utf8"),
    );
    expect(
      report.outcomes.map((entry: { id: string; exitCode: number | null }) => [
        entry.id,
        entry.exitCode,
      ]),
    ).toEqual([
      ["e-project", 0],
      ["x2-mcp-extension", null],
    ]);
    expect(report.outcomes[1].blockedBy).toBe("prepare-extension");
  });

  it("overlaps stable API consumers and joins them before an unknown gate", async () => {
    const fixture = makeFixture();
    for (const id of ["e-project", "h-project-agents"])
      fixture.writeScript(
        id,
        `node --input-type=module <<'JS'\nimport {existsSync,writeFileSync} from 'node:fs';\nwriteFileSync('${id}.started','');\nwhile(!existsSync('release')) await new Promise(r=>setTimeout(r,10));\nwriteFileSync('${id}.finished','');\nprocess.exit('${id}' === 'e-project' ? 5 : 0);\nJS\n`,
      );
    fixture.writeScript(
      "z-later",
      "test -f e-project.finished && test -f h-project-agents.finished\necho joined >> marker.log\n",
    );
    const child = spawn(process.execPath, ["scripts/verify/runner.mjs"], {
      cwd: fixture.root,
      stdio: "ignore",
      env: machineGuardEnvironment({}),
    });
    const completed = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
    try {
      await waitFor(
        () =>
          ["e-project", "h-project-agents"].every((id) =>
            existsSync(join(fixture.root, `${id}.started`)),
          ),
        20_000,
      );
      expect(markerLines(fixture.root)).toEqual([]);
      writeFileSync(join(fixture.root, "release"), "");
      expect(await completed).toBe(1);
      expect(markerLines(fixture.root)).toEqual(["joined"]);
      const report = JSON.parse(
        readFileSync(join(fixture.singleRunDirectory(), "report.json"), "utf8"),
      );
      expect(
        report.outcomes.map((entry: { id: string; exitCode: number }) => [
          entry.id,
          entry.exitCode,
        ]),
      ).toEqual([
        ["e-project", 5],
        ["h-project-agents", 0],
        ["z-later", 0],
      ]);
      expect(report.preparation.map((entry: { id: string }) => entry.id)).toEqual([
        "prepare-install",
        "prepare-server",
      ]);
    } finally {
      writeFileSync(join(fixture.root, "release"), "");
      child.kill("SIGTERM");
      await completed;
    }
  });

  it("keeps distinct preparation evidence across unknown gate barriers", () => {
    const fixture = makeFixture();
    for (const id of ["e-project", "g-unknown", "h-project-agents"])
      fixture.writeScript(id, `echo ${id} >> marker.log\n`);
    const result = fixture.run([]);
    expect(result.status).toBe(0);
    expect(markerLines(fixture.root)).toEqual(["e-project", "g-unknown", "h-project-agents"]);
    const report = JSON.parse(
      readFileSync(join(fixture.singleRunDirectory(), "report.json"), "utf8"),
    );
    expect(report.preparation).toHaveLength(4);
    expect(
      new Set(report.preparation.map((entry: { logPath: string }) => entry.logPath)).size,
    ).toBe(4);
    for (const entry of report.preparation) expect(existsSync(entry.logPath)).toBe(true);
  });

  it("forwards the first signal to all gates, lets nested launchers clean up, and kills detached stragglers at one deadline", async () => {
    const fixture = makeFixture();
    writeFileSync(
      join(fixture.root, "nested.mjs"),
      `
import { writeFileSync } from 'node:fs';
const id = process.argv[2];
process.on('SIGTERM', () => {
  writeFileSync(id + '.forwarded', '');
  if (id === 'e') setTimeout(() => { writeFileSync(id + '.cleaned', ''); process.exit(0); }, 250);
});
process.on('SIGINT', () => {});
writeFileSync(id + '.nested.pid', String(process.pid));
setInterval(() => {}, 1000);
`,
    );
    writeFileSync(
      join(fixture.root, "launcher.mjs"),
      `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const id = process.argv[2];
const nested = spawn(process.execPath, ['nested.mjs', id], { detached: true, stdio: 'ignore' });
writeFileSync(id + '.launcher.pid', String(process.pid));
process.on('SIGTERM', () => process.kill(-nested.pid, 'SIGTERM'));
process.on('SIGINT', () => {});
nested.on('exit', () => process.exit(0));
`,
    );
    for (const id of ["e-project", "h-project-agents"])
      fixture.writeScript(id, `exec node launcher.mjs ${id.split("-")[0]}\n`);
    fixture.writeScript("z-later", "echo z-later >> marker.log\n");
    const child = spawn(process.execPath, ["scripts/verify/runner.mjs"], {
      cwd: fixture.root,
      stdio: ["ignore", "ignore", "pipe"],
      env: machineGuardEnvironment({}),
    });
    let errors = "";
    child.stderr?.on("data", (chunk) => {
      errors += chunk;
    });
    const completed = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
    const pid = (id: string) => Number(readFileSync(join(fixture.root, id + ".pid"), "utf8"));
    try {
      await waitFor(() =>
        ["e", "h"].every((id) => existsSync(join(fixture.root, id + ".nested.pid"))),
      );
      const started = Date.now();
      child.kill("SIGTERM");
      await waitFor(() =>
        ["e", "h"].every((id) => existsSync(join(fixture.root, id + ".forwarded"))),
      );
      child.kill("SIGINT");
      await waitFor(() => existsSync(join(fixture.root, "e.cleaned")));
      expect(isAlive(pid("h.nested"))).toBe(true);
      expect(await completed, errors).toBe(143);
      expect(Date.now() - started).toBeLessThan(14_000);
      expect(markerLines(fixture.root)).toEqual([]);
      for (const id of ["e.launcher", "e.nested", "h.launcher", "h.nested"]) {
        await waitFor(() => !isAlive(pid(id)));
      }
      const report = JSON.parse(
        readFileSync(join(fixture.singleRunDirectory(), "report.json"), "utf8"),
      );
      expect(report.interrupted).toEqual({ signal: "SIGTERM", exitCode: 143 });
      expect(report.outcomes.map((entry: { id: string }) => entry.id)).toEqual([
        "e-project",
        "h-project-agents",
      ]);
      expect(report.failed).toBe(2);
      expect(report.outcomes[0]).toMatchObject({ status: "failed", exitCode: 0, signal: null });
      expect(report.outcomes[1].signal).toBe("SIGKILL");
    } finally {
      child.kill("SIGTERM");
      for (const file of readdirSync(fixture.root).filter((name) => name.endsWith(".pid"))) {
        try {
          process.kill(Number(readFileSync(join(fixture.root, file), "utf8")), "SIGKILL");
        } catch {}
      }
      await completed;
    }
  }, 25_000);

  it("直接调用 runner 也接受 package runner 转发的前导 --", () => {
    const fixture = makeFixture();
    fixture.writeScript("a-first", "echo a-first >> marker.log\n");
    fixture.writeScript("b-second", "echo b-second >> marker.log\n");

    const result = fixture.runDirect(["--", "--only=a-first"]);

    expect(result.status).toBe(0);
    expect(markerLines(fixture.root)).toEqual(["a-first"]);
  });
});

describe("verify runner machine guard", () => {
  it("负载判定按核数与可用内存区分「偏高」与「不适合开跑」", () => {
    const healthy = { cpus: 8, totalMemMB: 16_384, freeMemMB: 4_096, load: [1, 1, 1] };
    expect(unfitMachine(healthy)).toBe(false);
    expect(loadedMachine(healthy)).toBe(false);

    const busy = { cpus: 8, totalMemMB: 16_384, freeMemMB: 2_048, load: [7, 4, 2] };
    expect(unfitMachine(busy)).toBe(false);
    expect(loadedMachine(busy)).toBe(true);

    const saturated = { cpus: 8, totalMemMB: 16_384, freeMemMB: 2_048, load: [12, 8, 6] };
    expect(unfitMachine(saturated)).toBe(true);
    expect(unfitReason(saturated)).toContain("loadavg 12");

    const idle = { cpus: 8, totalMemMB: 16_384, freeMemMB: 84, load: [1, 1, 1] };
    expect(loadedMachine(idle)).toBe(false);
    // macOS 的 freemem() 在健康机器上也只有几百 MB，所以判定不看可用内存（数字只进报告）。
    expect(unfitMachine(idle)).toBe(false);

    expect(machineState({ [MACHINE_STATE_ENV]: JSON.stringify(saturated) })).toEqual(saturated);
    expect(machineState({}).cpus).toBeGreaterThan(0);
  });

  it("机器负载过高时拒绝开跑：不建运行目录，退出码 2", () => {
    const fixture = makeFixture();
    fixture.writeScript("a-pass", "echo a-pass >> marker.log\n");

    const result = fixture.run(["--only", "a-pass"], {
      [LOADED_BYPASS_ENV]: "0",
      [MACHINE_STATE_ENV]: JSON.stringify({
        cpus: 8,
        totalMemMB: 16_384,
        freeMemMB: 84,
        load: [13, 9, 5],
      }),
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("BLOCKED");
    expect(result.stderr).toContain(`${LOADED_BYPASS_ENV}=1`);
    expect(markerLines(fixture.root)).toEqual([]);
    expect(fixture.runsDirectoryExists()).toBe(false);
  });

  it("负载偏高且有门禁失败时，终端提示先看 uptime 再单独复跑", () => {
    const fixture = makeFixture();
    fixture.writeScript("a-fail", "echo a-fail >> marker.log\nexit 1\n");

    const result = fixture.run(["--only", "a-fail"], {
      [MACHINE_STATE_ENV]: JSON.stringify({
        cpus: 8,
        totalMemMB: 16_384,
        freeMemMB: 2_048,
        load: [7, 4, 2],
      }),
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Verification note=机器负载偏高");
    expect(result.stdout).toContain("uptime");
  });

  it("显式放行时，满载机器上仍然开跑并把负载写进报告", () => {
    const fixture = makeFixture();
    fixture.writeScript("a-pass", "echo a-pass >> marker.log\n");

    const result = fixture.run(["--only", "a-pass"], {
      [LOADED_BYPASS_ENV]: "1",
      [MACHINE_STATE_ENV]: JSON.stringify({
        cpus: 8,
        totalMemMB: 16_384,
        freeMemMB: 84,
        load: [13, 9, 5],
      }),
    });

    expect(result.status).toBe(0);
    expect(markerLines(fixture.root)).toEqual(["a-pass"]);
    const report = JSON.parse(
      readFileSync(join(fixture.singleRunDirectory(), "report.json"), "utf8"),
    );
    expect(report.machine.start).toEqual({
      cpus: 8,
      totalMemMB: 16_384,
      freeMemMB: 84,
      load: [13, 9, 5],
    });
  });
});
