import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { browserAutomationRequestSchema } from "../src/contracts/browser-automation";
import { BROWSER_HOST_SETUP_COMMAND } from "../src/contracts/browser-host";
import { ID_PREFIXES, newId } from "../src/contracts/ids";
import { startWorkerBrowserControlLoop } from "../src/worker/browser/control";
import {
  handleBrowserControlCommand,
  WorkerBrowserRuntime,
} from "../src/worker/browser/supervisor";
import { workerBrowserPaths } from "../src/worker/browser/paths";
import {
  processAlive,
  requestFixture,
  waitFor,
  writeFakeHostInstall,
} from "./fixtures/worker-browser";

const stateDirs: string[] = [];

async function tempState(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sprout-worker-browser-supervisor-"));
  stateDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of stateDirs.splice(0))
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

const probeOptions = {
  platform: "linux" as const,
  arch: "x64" as const,
  uid: 501,
  sandboxBlocked: () => false,
  missingLibraries: async () => [],
};

function command(operation = "status", requestId = "browser-host-req-1") {
  return browserAutomationRequestSchema.parse(requestFixture(operation, { requestId }));
}

async function pidFromFile(stateDir: string, environmentId = "env_abcdef01"): Promise<number> {
  const paths = workerBrowserPaths(stateDir);
  const value = await waitFor(
    () => readFile(paths.pidFile(environmentId), "utf8").catch(() => ""),
    (raw) => raw.trim().length > 0,
  );
  return Number.parseInt(value.trim(), 10);
}

describe("worker BrowserHost supervisor", () => {
  it("starts a host on demand, reports results, and cleans processes on shutdown", async () => {
    const stateDir = await tempState();
    const starts = join(stateDir, "starts.txt");
    await writeFakeHostInstall(stateDir);
    const runtime = new WorkerBrowserRuntime({
      stateDir,
      env: {
        FAKE_HOST_MODE: "ok",
        FAKE_BROWSER_VERSION: "1.0.0",
        FAKE_HOST_STARTS: starts,
      },
      probeOptions,
      stopTimeoutMs: 500,
    });
    expect((await runtime.initialize()).state).toBe("ready");
    const result = await handleBrowserControlCommand(runtime, command());
    expect(result).toMatchObject({
      requestId: "browser-host-req-1",
      ok: true,
      result: { fake: true, operation: "status", environmentId: "env_abcdef01" },
    });
    const pid = await pidFromFile(stateDir);
    expect(processAlive(pid)).toBe(true);
    expect((await runtime.capability).state).toBe("ready");
    expect((await readFile(starts, "utf8")).trim().split("\n")).toHaveLength(1);

    await runtime.shutdown();
    expect(
      await waitFor(
        async () => processAlive(pid),
        (alive) => !alive,
        2_000,
      ),
    ).toBe(false);
    const paths = workerBrowserPaths(stateDir);
    expect(
      await stat(paths.pidFile("env_abcdef01"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);
    expect(
      await stat(paths.environmentRoot("env_abcdef01"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);
  });

  it("surfaces remote host errors and setup requirements", async () => {
    const errorDir = await tempState();
    await writeFakeHostInstall(errorDir);
    const errorRuntime = new WorkerBrowserRuntime({
      stateDir: errorDir,
      env: { FAKE_HOST_MODE: "error", FAKE_BROWSER_VERSION: "1.0.0" },
      probeOptions,
      stopTimeoutMs: 500,
    });
    await errorRuntime.initialize();
    const failed = await handleBrowserControlCommand(errorRuntime, command());
    expect(failed).toMatchObject({
      ok: false,
      error: {
        tag: "BrowserAutomationExecutionError",
        message: "fake failure",
        detail: { reason: "nope" },
      },
    });
    await errorRuntime.shutdown();

    const setupDir = await tempState();
    const starts = join(setupDir, "starts.txt");
    await writeFakeHostInstall(setupDir);
    const setupRuntime = new WorkerBrowserRuntime({
      stateDir: setupDir,
      env: {
        FAKE_HOST_MODE: "setup",
        FAKE_BROWSER_VERSION: "1.0.0",
        FAKE_HOST_STARTS: starts,
      },
      probeOptions,
      restartDelaysMs: [30],
      stopTimeoutMs: 500,
    });
    await setupRuntime.initialize();
    const setup = await handleBrowserControlCommand(setupRuntime, command());
    expect(setup).toMatchObject({
      ok: false,
      error: {
        tag: "BrowserHostSetupRequiredError",
        setup: { need: "libraries", command: BROWSER_HOST_SETUP_COMMAND },
      },
    });
    expect(setupRuntime.capability).toMatchObject({
      state: "unavailable",
      reason: "missing_libraries",
    });
    await new Promise((resolveWait) => setTimeout(resolveWait, 120));
    expect((await readFile(starts, "utf8")).trim().split("\n")).toHaveLength(1);
    expect(setupRuntime.capability.reason).toBe("missing_libraries");
    await setupRuntime.shutdown();
  });

  it("maps probe setup diagnostics before spawning and keeps them out of control errors", async () => {
    const stateDir = await tempState();
    const starts = join(stateDir, "starts.txt");
    await writeFakeHostInstall(stateDir);
    const runtime = new WorkerBrowserRuntime({
      stateDir,
      env: {
        FAKE_HOST_MODE: "ok",
        FAKE_BROWSER_VERSION: "1.0.0",
        FAKE_HOST_STARTS: starts,
      },
      probeOptions: {
        ...probeOptions,
        missingLibraries: async () => ["libnss3.so"],
      },
    });
    const capability = await runtime.initialize();
    expect(capability).toMatchObject({
      state: "unavailable",
      reason: "missing_libraries",
    });
    const result = await handleBrowserControlCommand(runtime, command());
    expect(result).toMatchObject({
      ok: false,
      error: {
        tag: "BrowserHostSetupRequiredError",
        setup: { need: "libraries", command: BROWSER_HOST_SETUP_COMMAND },
      },
    });
    expect(
      await stat(starts)
        .then(() => true)
        .catch(() => false),
    ).toBe(false);
    await runtime.shutdown();
  });

  it("reports start failure, keeps retrying, and stops cleanly", async () => {
    const stateDir = await tempState();
    const starts = join(stateDir, "starts.txt");
    await writeFakeHostInstall(stateDir);
    const runtime = new WorkerBrowserRuntime({
      stateDir,
      env: {
        FAKE_HOST_MODE: "crash-before-hello",
        FAKE_BROWSER_VERSION: "1.0.0",
        FAKE_HOST_STARTS: starts,
      },
      probeOptions,
      restartDelaysMs: [40],
      stopTimeoutMs: 300,
    });
    await runtime.initialize();
    const result = await handleBrowserControlCommand(runtime, command());
    expect(result).toMatchObject({
      ok: false,
      error: { tag: "BrowserHostUnavailableError" },
    });
    expect(runtime.capability).toMatchObject({
      state: "unavailable",
      reason: "start_failed",
    });
    await waitFor(
      () =>
        readFile(starts, "utf8")
          .then((raw) => raw.trim().split("\n").length)
          .catch(() => 0),
      (count) => count >= 2,
      2_000,
    );
    await runtime.shutdown();
    const countAfterStop = (await readFile(starts, "utf8")).trim().split("\n").length;
    await new Promise((resolveWait) => setTimeout(resolveWait, 120));
    expect((await readFile(starts, "utf8")).trim().split("\n").length).toBe(countAfterStop);
  });

  it("restarts after a crash once and recovers capability to ready", async () => {
    const stateDir = await tempState();
    const starts = join(stateDir, "starts.txt");
    const marker = join(stateDir, "crashed-marker");
    await writeFakeHostInstall(stateDir);
    const runtime = new WorkerBrowserRuntime({
      stateDir,
      env: {
        FAKE_HOST_MODE: "crash-once",
        FAKE_BROWSER_VERSION: "1.0.0",
        FAKE_HOST_STARTS: starts,
        FAKE_CRASH_MARKER: marker,
      },
      probeOptions,
      restartDelaysMs: [100],
      stopTimeoutMs: 300,
    });
    await runtime.initialize();
    const crashed = await handleBrowserControlCommand(runtime, command());
    expect(crashed).toMatchObject({
      ok: false,
      error: { tag: "BrowserHostUnavailableError" },
    });
    expect(runtime.capability).toMatchObject({
      state: "unavailable",
      reason: "crashed",
    });
    const ready = await waitFor(
      async () => runtime.capability,
      (capability) => capability.state === "ready",
      3_000,
    );
    expect(ready).toEqual({ state: "ready", reason: null, message: null });
    const startsLines = (await readFile(starts, "utf8")).trim().split("\n");
    expect(startsLines).toHaveLength(2);
    const nextPid = await pidFromFile(stateDir);
    expect(processAlive(nextPid)).toBe(true);
    const retried = await handleBrowserControlCommand(
      runtime,
      command("status", "browser-host-req-2"),
    );
    expect(retried).toMatchObject({ ok: true });
    await runtime.shutdown();
    expect(
      await waitFor(
        async () => processAlive(nextPid),
        (alive) => !alive,
        2_000,
      ),
    ).toBe(false);
  });

  it("restarts after an idle process kill and leaves no orphan", async () => {
    const stateDir = await tempState();
    const starts = join(stateDir, "starts.txt");
    await writeFakeHostInstall(stateDir);
    const runtime = new WorkerBrowserRuntime({
      stateDir,
      env: {
        FAKE_HOST_MODE: "ok",
        FAKE_BROWSER_VERSION: "1.0.0",
        FAKE_HOST_STARTS: starts,
      },
      probeOptions,
      restartDelaysMs: [100],
      stopTimeoutMs: 300,
    });
    await runtime.initialize();
    expect(await handleBrowserControlCommand(runtime, command())).toMatchObject({ ok: true });
    const firstPid = await pidFromFile(stateDir);
    process.kill(-firstPid, "SIGKILL");
    await waitFor(
      async () => runtime.capability,
      (capability) => capability.reason === "crashed",
      1_000,
    );
    await waitFor(
      async () => pidFromFile(stateDir).catch(() => 0),
      (pid) => pid > 0 && pid !== firstPid,
      3_000,
    );
    const secondPid = await pidFromFile(stateDir);
    await waitFor(
      async () => runtime.capability,
      (capability) => capability.state === "ready",
      3_000,
    );
    expect(processAlive(secondPid)).toBe(true);
    expect(
      await waitFor(
        async () => processAlive(firstPid),
        (alive) => !alive,
        1_000,
      ),
    ).toBe(false);
    await runtime.shutdown();
    expect(
      await waitFor(
        async () => processAlive(secondPid),
        (alive) => !alive,
        2_000,
      ),
    ).toBe(false);
  });

  it("polls authenticated worker commands and returns host results", async () => {
    const stateDir = await tempState();
    await writeFakeHostInstall(stateDir);
    const runtime = new WorkerBrowserRuntime({
      stateDir,
      env: { FAKE_HOST_MODE: "ok", FAKE_BROWSER_VERSION: "1.0.0" },
      probeOptions,
      stopTimeoutMs: 300,
    });
    await runtime.initialize();
    const session = {
      machineId: newId(ID_PREFIXES.machine),
      generation: 1,
      bootId: newId(ID_PREFIXES.boot),
      attemptId: randomUUID(),
    };
    const identity = {
      version: 1 as const,
      server: "http://127.0.0.1:43123",
      allowHttpOrigins: ["http://127.0.0.1:43123"],
      machineId: session.machineId,
      secret: randomBytes(32).toString("base64url"),
    };
    const bodies: Array<Record<string, unknown>> = [];
    const loop = startWorkerBrowserControlLoop({
      identity,
      runtime,
      waitMs: 1_000,
      pollMs: 5,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        bodies.push(body);
        if (bodies.length === 1) {
          return Response.json({
            version: 3,
            requestId: "req_01234567",
            ok: true,
            data: { commands: [command("status", "browser-host-req-9")] },
          });
        }
        return Response.json({
          version: 3,
          requestId: "req_01234567",
          ok: true,
          data: { commands: [] },
        });
      },
    });
    loop.setSession(session);
    await waitFor(
      async () => bodies,
      (sent) =>
        sent.some((body) => Array.isArray(body.results) && (body.results as unknown[]).length > 0),
      2_000,
    );
    await loop.stop();
    expect(bodies[0]).toMatchObject({
      version: 3,
      session,
      results: [],
      waitMs: 1_000,
    });
    expect(bodies[0]).toMatchObject({ secret: identity.secret });
    const withResult = bodies.find(
      (body) => Array.isArray(body.results) && (body.results as unknown[]).length > 0,
    )!;
    expect(withResult).toMatchObject({ waitMs: 0 });
    const results = withResult.results as Array<Record<string, unknown>>;
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      requestId: "browser-host-req-9",
      ok: true,
      result: { fake: true, operation: "status" },
    });
    await runtime.shutdown();
  });

  it("wakes pending polling backoff when stopped", async () => {
    const stateDir = await tempState();
    const runtime = new WorkerBrowserRuntime({ stateDir });
    const session = {
      machineId: newId(ID_PREFIXES.machine),
      generation: 1,
      bootId: newId(ID_PREFIXES.boot),
      attemptId: randomUUID(),
    };
    let failedRequest: (() => void) | undefined;
    const requested = new Promise<void>((resolveRequested) => {
      failedRequest = resolveRequested;
    });
    const loop = startWorkerBrowserControlLoop({
      identity: {
        version: 1 as const,
        server: "http://127.0.0.1:43123",
        allowHttpOrigins: ["http://127.0.0.1:43123"],
        machineId: session.machineId,
        secret: randomBytes(32).toString("base64url"),
      },
      runtime,
      waitMs: 1_000,
      pollMs: 5,
      fetchImpl: async () => {
        failedRequest?.();
        throw new Error("gateway unavailable");
      },
    });
    loop.setSession(session);
    await requested;
    const startedAt = Date.now();
    await loop.stop();
    expect(Date.now() - startedAt).toBeLessThan(300);
    await runtime.shutdown();
  });
});
