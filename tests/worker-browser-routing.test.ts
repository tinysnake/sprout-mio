import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
  browserAutomationRequestSchema,
  type BrowserAutomationRequest,
} from "../src/contracts/browser-automation";
import {
  BROWSER_HOST_SETUP_COMMAND,
  type BrowserHostCapability,
} from "../src/contracts/browser-host";
import { capabilitySnapshotSchema } from "../src/contracts/machine";
import { ID_PREFIXES, newId } from "../src/contracts/ids";
import { remoteEnvironmentId } from "../src/contracts/environment";
import { requestFixture } from "./fixtures/worker-browser";

const directory = mkdtempSync(join(tmpdir(), "sprout-worker-browser-routing-"));
process.env.DATABASE_URL = join(directory, "routing.sqlite");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");

const { seedRemoteActor } = await import("./fixtures/remote-actors");
const { BrowserHostRemoteError, BrowserHostSetupRequiredError, BrowserHostUnavailableError } =
  await import("../src/server/browser-host-supervisor");
const { closeWorkerBrowserChannel, pollWorkerBrowser, requestWorkerBrowser } =
  await import("../src/server/worker-browser-channel");

function parsed(operation: string, requestId: string, environmentId = "env_abcdef01") {
  return browserAutomationRequestSchema.parse(
    requestFixture(operation, { requestId, environmentId }),
  );
}

describe("worker browser control channel", () => {
  const machineId = newId(ID_PREFIXES.machine);

  it("queues commands, returns results, maps errors, and closes pending requests", async () => {
    const okRequest = parsed("status", "req-channel-1");
    const pendingOk = requestWorkerBrowser(machineId, okRequest);
    const commands = await pollWorkerBrowser(machineId, [], 50);
    expect(commands.map((command) => command.requestId)).toEqual(["req-channel-1"]);
    expect(await pollWorkerBrowser(machineId, [], 10)).toEqual([]);
    await pollWorkerBrowser(
      machineId,
      [{ requestId: "req-channel-1", ok: true, result: { value: 42 } }],
      0,
    );
    await expect(pendingOk).resolves.toEqual({ value: 42 });

    const setupRequest = parsed("status", "req-channel-2");
    const pendingSetup = requestWorkerBrowser(machineId, setupRequest);
    await pollWorkerBrowser(machineId, [], 0);
    await pollWorkerBrowser(
      machineId,
      [
        {
          requestId: "req-channel-2",
          ok: false,
          error: {
            tag: "BrowserHostSetupRequiredError",
            message: "setup needed",
            setup: { need: "libraries", command: BROWSER_HOST_SETUP_COMMAND },
          },
        },
      ],
      0,
    );
    await expect(pendingSetup).rejects.toBeInstanceOf(BrowserHostSetupRequiredError);
    await expect(pendingSetup).rejects.toMatchObject({
      setup: { need: "libraries", command: BROWSER_HOST_SETUP_COMMAND },
    });

    const unavailableRequest = parsed("status", "req-channel-3");
    const pendingUnavailable = requestWorkerBrowser(machineId, unavailableRequest);
    await pollWorkerBrowser(machineId, [], 0);
    await pollWorkerBrowser(
      machineId,
      [
        {
          requestId: "req-channel-3",
          ok: false,
          error: { tag: "BrowserHostUnavailableError", message: "host is down" },
        },
      ],
      0,
    );
    await expect(pendingUnavailable).rejects.toBeInstanceOf(BrowserHostUnavailableError);

    const remoteRequest = parsed("status", "req-channel-4");
    const pendingRemote = requestWorkerBrowser(machineId, remoteRequest);
    await pollWorkerBrowser(machineId, [], 0);
    await pollWorkerBrowser(
      machineId,
      [
        {
          requestId: "req-channel-4",
          ok: false,
          error: {
            tag: "BrowserAutomationExecutionError",
            message: "remote failed",
            detail: { reason: "boom" },
          },
        },
      ],
      0,
    );
    await expect(pendingRemote).rejects.toBeInstanceOf(BrowserHostRemoteError);
    await expect(pendingRemote).rejects.toMatchObject({
      _tag: "BrowserAutomationExecutionError",
      message: "remote failed",
      detail: { reason: "boom" },
    });

    const closeRequest = parsed("status", "req-channel-5");
    const pendingClose = requestWorkerBrowser(machineId, closeRequest);
    closeWorkerBrowserChannel(machineId);
    await expect(pendingClose).rejects.toBeInstanceOf(BrowserHostUnavailableError);
    await expect(pendingClose).rejects.toThrow("The worker disconnected.");
  });

  it("never sends duplicate pending request ids", async () => {
    const machine = newId(ID_PREFIXES.machine);
    const request = parsed("status", "req-channel-dup");
    const first = requestWorkerBrowser(machine, request);
    await expect(requestWorkerBrowser(machine, request)).rejects.toBeInstanceOf(
      BrowserHostRemoteError,
    );
    closeWorkerBrowserChannel(machine);
    await expect(first).rejects.toBeInstanceOf(BrowserHostUnavailableError);
  });
});

const { startRuntime, shutdownRuntime, runtimeSnapshot, stopLocalBrowserHost } =
  await import("../src/server/runtime");
const { sqlite } = await import("../src/db");
const { createMachine, saveProjectMachineBinding } = await import("../src/domain/machine");
const { enrollWorker, exchangeWorker, openWorker, closeWorker, workerResponse } =
  await import("../src/server/worker-gateway");
const { environmentTargetForEnvironmentId } = await import("../src/server/environment-target");
const { browserHostForEnvironment, RemoteWorkerBrowserHost } =
  await import("../src/server/browser/remote-host");
const { LocalBrowserHostClient } = await import("../src/server/browser-host-supervisor");

const ownerId = "browser-routing-owner";
const projectId = newId(ID_PREFIXES.project);
let environmentId = "";
let bootId = "";
let context: { userId: string; requestId: string; bootId: string; now: Date };
let secret = "";
let session: ReturnType<typeof openWorker>["session"] | undefined;
let seq = 0;

function capabilityFor(browserHost: BrowserHostCapability) {
  return capabilitySnapshotSchema.parse({
    platform: "linux",
    arch: "x64",
    workerVersion: "test",
    browserHost,
    shells: [],
    remoteOperations: [],
  });
}

function exchangeWith(browserHost: BrowserHostCapability) {
  const used = ++seq;
  return exchangeWorker(
    {
      version: 3,
      requestId: newId(ID_PREFIXES.request),
      secret,
      session: session!,
      seq: used,
      mode: "normal",
      capability: capabilityFor(browserHost),
      observations: [],
      remote: { results: [], fenceAcks: [], mcp: [], mcpCursors: [] },
    },
    { ...context, now: new Date() },
  );
}

async function pollBrowser(
  results: ReadonlyArray<Record<string, unknown>>,
  waitMs = 0,
  requestSecret = secret,
) {
  const response = await workerResponse(
    "browser",
    new Request("http://127.0.0.1/api/worker/browser", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-sprout-request-id": newId(ID_PREFIXES.request),
      },
      body: JSON.stringify({
        version: 3,
        requestId: newId(ID_PREFIXES.request),
        secret: requestSecret,
        session,
        results,
        waitMs,
      }),
    }),
  );
  return { response, body: (await response.json()) as Record<string, unknown> };
}

describe("remote worker browser routing", () => {
  beforeAll(async () => {
    await startRuntime();
    sqlite
      .prepare(
        "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
      )
      .run(ownerId, ownerId, `${ownerId}@example.test`);
    sqlite
      .prepare("INSERT INTO project(id,name,created_by) VALUES (?,'Browser Routing',?)")
      .run(projectId, ownerId);
    bootId = runtimeSnapshot().bootId!;
    seedRemoteActor(sqlite, ownerId, projectId, bootId);
    context = {
      userId: ownerId,
      requestId: newId(ID_PREFIXES.request),
      bootId,
      now: new Date(),
    };
    const machine = createMachine({ name: "Remote Browser Machine" }, { ...context });
    const createdMachineId = machine.detail.machine.id;
    saveProjectMachineBinding(
      { projectId, machineId: createdMachineId, description: "fixture", expectedRevision: null },
      context,
    );
    environmentId = remoteEnvironmentId(projectId, createdMachineId);
    secret = randomBytes(32).toString("base64url");
    const wire = {
      machineId: createdMachineId,
      secret,
      version: 3 as const,
      requestId: newId(ID_PREFIXES.request),
    };
    enrollWorker({ ...wire, ticket: machine.ticket }, context);
    session = openWorker({ ...wire, attemptId: randomUUID() }, context).session;
  });

  afterAll(async () => {
    await stopLocalBrowserHost("env_12345678").catch(() => undefined);
    await shutdownRuntime("worker-browser-routing-done");
    sqlite.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("routes remote_machine environments to the authenticated worker and keeps local routing intact", async () => {
    const target = environmentTargetForEnvironmentId(environmentId);
    expect(target).toMatchObject({ hostScope: "worker", kind: "remote_machine" });
    const host = browserHostForEnvironment(environmentId);
    expect(host).toBeInstanceOf(RemoteWorkerBrowserHost);

    const localHost = browserHostForEnvironment("env_12345678");
    expect(localHost).not.toBeInstanceOf(RemoteWorkerBrowserHost);
    expect(localHost).toBeInstanceOf(LocalBrowserHostClient);

    const remoteHost = sqlite
      .prepare("SELECT host_id AS hostId FROM environment WHERE id = ?")
      .get(environmentId) as { hostId: string };
    const containerEnvironmentId = newId(ID_PREFIXES.environment);
    sqlite
      .prepare(
        "INSERT INTO environment(project_id, id, kind, host_id, host_scope, created_at) VALUES (?, ?, 'container', ?, 'worker', ?)",
      )
      .run(projectId, containerEnvironmentId, remoteHost.hostId, Date.now());
    expect(browserHostForEnvironment(containerEnvironmentId)).toBeInstanceOf(
      RemoteWorkerBrowserHost,
    );

    exchangeWith({ state: "ready", reason: null, message: null });
    const readyHost = browserHostForEnvironment(environmentId);
    const request: BrowserAutomationRequest = parsed(
      "status",
      "req-remote-browser-1",
      environmentId,
    );
    const pending = readyHost.request(request);
    const firstPoll = await pollBrowser([], 100);
    expect(firstPoll.response.status).toBe(200);
    expect(firstPoll.body).toMatchObject({ ok: true });
    const data = firstPoll.body.data as { commands: BrowserAutomationRequest[] };
    expect(data.commands).toHaveLength(1);
    expect(data.commands[0]).toMatchObject({
      requestId: "req-remote-browser-1",
      environmentId,
      operation: "status",
    });

    const secondPoll = await pollBrowser([
      {
        requestId: data.commands[0]!.requestId,
        ok: true,
        result: { worker: "fake-host", operation: "status" },
      },
    ]);
    expect(secondPoll.body).toMatchObject({ ok: true, data: { commands: [] } });
    await expect(pending).resolves.toEqual({ worker: "fake-host", operation: "status" });

    const unauthenticated = await pollBrowser([], 0, randomBytes(32).toString("base64url"));
    expect(unauthenticated.response.status).toBe(401);
    expect(unauthenticated.body).toMatchObject({
      ok: false,
      error: { code: "unauthorized" },
    });
  });

  it("gates remote requests on reported BrowserHost capability and worker connection", async () => {
    exchangeWith({
      state: "unavailable",
      reason: "missing_libraries",
      message: "Install the browser libraries before using the browser.",
    });
    const gated = browserHostForEnvironment(environmentId);
    const request = parsed("status", "req-remote-browser-2", environmentId);
    await expect(gated.request(request)).rejects.toBeInstanceOf(BrowserHostUnavailableError);
    await expect(gated.request(request)).rejects.toThrow(
      "Install the browser libraries before using the browser.",
    );
    expect((await pollBrowser([], 0)).body.data).toEqual({ commands: [] });

    exchangeWith({ state: "ready", reason: null, message: null });
    const ready = browserHostForEnvironment(environmentId);
    const pending = ready.request(parsed("status", "req-remote-browser-3", environmentId));
    const closed = closeWorker(
      {
        version: 3,
        requestId: newId(ID_PREFIXES.request),
        secret,
        session: session!,
      },
      { ...context, now: new Date() },
    );
    expect(closed.closed).toBe(true);
    await expect(pending).rejects.toBeInstanceOf(BrowserHostUnavailableError);
    await expect(
      browserHostForEnvironment(environmentId).request(
        parsed("status", "req-remote-browser-4", environmentId),
      ),
    ).rejects.toThrow("worker is not connected");
  });
});
