import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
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
import { test } from "vite-plus/test";

const root = mkdtempSync(join(tmpdir(), "container-browser-"));
const dockerState = join(root, "docker");
process.env.DATABASE_URL = join(root, "container-browser.sqlite");
process.env.SPROUT_ENVIRONMENT_ROOT = join(root, "environments");
process.env.SPROUT_DOCKER_BIN = join(import.meta.dirname, "fixtures", "fake-docker.mjs");
process.env.SPROUT_FAKE_DOCKER_STATE = dockerState;
const IMAGE = "registry.example.test/sprout-browser-runtime";
const DIGEST = "b".repeat(64);
process.env.SPROUT_CONTAINER_IMAGE = `${IMAGE}@sha256:${DIGEST}`;
chmodSync(process.env.SPROUT_DOCKER_BIN, 0o755);

const { ID_PREFIXES, newId } = await import("../src/contracts/ids");
const { sqlite } = await import("../src/db");
const { migrateDatabase } = await import("../src/db/migrate");
const { hashCredential } = await import("../src/domain/machine");
const { createWorkspaceEnvironment } = await import("../src/domain/environment");
const { acquireLease, releaseLease } = await import("../src/server/lease");
const { containerBrowserCapability, containerHealth } =
  await import("../src/server/container-provider");
const { ContainerBrowserHostClient, containerBrowserHostForEnvironment } =
  await import("../src/server/container-browser-host");
const { cleanupContainerBrowserRuntimeSync, closeAllContainerBrowserHosts } =
  await import("../src/server/container-browser-lifecycle");
const { browserHostForEnvironment } = await import("../src/server/browser/remote-host");
const { BrowserBroker } = await import("../src/server/browser/broker");
const { BrowserHostRemoteError, BrowserHostSetupRequiredError, BrowserHostUnavailableError } =
  await import("../src/server/browser-host-supervisor");
const { BROWSER_HOST_PROTOCOL_VERSION } = await import("../src/contracts/browser-host");
const { APP_VERSION } = await import("../src/contracts/version");
const { BROWSER_VERSION } = await import("../src/browser-host/release");
const { resolveBrowserTarget } = await import("../src/domain/browser-url");
type AgentRemoteContext = import("../src/server/lease").AgentRemoteContext;
type BrowserAutomationRequest =
  import("../src/contracts/browser-automation").BrowserAutomationRequest;
type ContainerBrowserHostClient =
  import("../src/server/container-browser-host").ContainerBrowserHostClient;

migrateDatabase();
const bootId = newId(ID_PREFIXES.boot);
const now = new Date();
sqlite
  .prepare(
    "INSERT INTO runtime_boot(id,started_at,phase,pid,app_version) VALUES (?,1,'ready',1,'test')",
  )
  .run(bootId);
sqlite
  .prepare(
    "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES ('owner','owner','owner@example.test',0,1,1)",
  )
  .run();

const TEST_ARCH = process.arch === "arm64" ? "arm64" : "x64";
const OTHER_ARCH = TEST_ARCH === "x64" ? "arm64" : "x64";

function actor(projectId: string, chatId: string): AgentRemoteContext {
  const issuedAt = Date.now();
  const profileId = newId(ID_PREFIXES.agentProfile);
  const instanceId = newId(ID_PREFIXES.instance);
  const runId = newId(ID_PREFIXES.run);
  sqlite
    .prepare("INSERT INTO agent_profile(id,name,created_by) VALUES (?,?,'owner')")
    .run(profileId, `Container Browser ${instanceId}`);
  sqlite
    .prepare(
      "INSERT INTO project_member(project_id,agent_profile_id,added_by) VALUES (?,?,'owner')",
    )
    .run(projectId, profileId);
  sqlite
    .prepare("INSERT INTO chat_member(chat_id,member_kind,member_id) VALUES (?,'agent',?)")
    .run(chatId, profileId);
  sqlite
    .prepare("INSERT INTO agent_instance(id,agent_profile_id,chat_id,project_id) VALUES (?,?,?,?)")
    .run(instanceId, profileId, chatId, projectId);
  sqlite
    .prepare(
      "INSERT INTO agent_run(id,instance_id,chat_id,project_id,request_id,status,started_at,session_id) VALUES (?,?,?,?,?,'running',?,?)",
    )
    .run(
      runId,
      instanceId,
      chatId,
      projectId,
      newId(ID_PREFIXES.request),
      Math.floor(now.getTime() / 1000),
      randomBytes(16).toString("hex"),
    );
  const grantId = newId(ID_PREFIXES.remoteToolGrant);
  sqlite
    .prepare(
      "INSERT INTO remote_tool_grant(id,secret_hash,user_id,project_id,chat_id,instance_id,run_id,issued_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?)",
    )
    .run(
      grantId,
      hashCredential(randomBytes(32).toString("base64url")),
      "owner",
      projectId,
      chatId,
      instanceId,
      runId,
      issuedAt,
      issuedAt + 3_600_000,
    );
  return {
    userId: "owner",
    projectId,
    chatId,
    instanceId,
    runId,
    grantId,
    bootId,
    now,
    requestId: newId(ID_PREFIXES.request),
  };
}

type SettingsOverrides = {
  network?: "none" | "egress";
  browserVolume?: string;
};

function settingsJson(overrides: SettingsOverrides = {}): string {
  return JSON.stringify({
    kind: "container",
    container: {
      uid: 1000,
      gid: 1000,
      pidsLimit: 64,
      network: overrides.network ?? "none",
      workDirectory: ".",
      ...(overrides.browserVolume === undefined ? {} : { browserVolume: overrides.browserVolume }),
    },
  });
}

type Focus = { projectId: string; environmentId: string; chatId: string; ctx: AgentRemoteContext };

function seed(name: string, overrides: SettingsOverrides = {}): Focus {
  const projectId = newId(ID_PREFIXES.project);
  sqlite
    .prepare("INSERT INTO project(id,name,created_by) VALUES (?,?,'owner')")
    .run(projectId, name);
  sqlite
    .prepare(
      "INSERT INTO project_profile(project_id,environment_kind,environment_settings_json,environment_revision,updated_at) VALUES (?,'container',?,1,1)",
    )
    .run(projectId, settingsJson(overrides));
  const chatId = newId(ID_PREFIXES.chat);
  sqlite
    .prepare(
      "INSERT INTO chat(id,project_id,kind,owner_kind,owner_id,created_by) VALUES (?,?,'crew','human','owner','owner')",
    )
    .run(chatId, projectId);
  const ctx = actor(projectId, chatId);
  const environmentId = createWorkspaceEnvironment({ projectId, kind: "container", now });
  return { projectId, environmentId, chatId, ctx };
}

function setSettings(projectId: string, overrides: SettingsOverrides): void {
  sqlite
    .prepare("UPDATE project_profile SET environment_settings_json=? WHERE project_id=?")
    .run(settingsJson(overrides), projectId);
}

function acquire(target: Focus, expectedGeneration: number): number {
  const mutation = acquireLease(
    {
      projectId: target.projectId,
      environmentId: target.environmentId,
      action: "acquire",
      expectedGeneration,
      requestId: newId(ID_PREFIXES.request),
    },
    target.ctx,
  );
  assert.equal(mutation.state, "completed");
  return mutation.completedGeneration!;
}

function release(target: Focus, expectedGeneration: number): number {
  const mutation = releaseLease(
    {
      projectId: target.projectId,
      environmentId: target.environmentId,
      action: "release",
      expectedGeneration,
      requestId: newId(ID_PREFIXES.request),
    },
    target.ctx,
  );
  assert.equal(mutation.state, "completed");
  return mutation.completedGeneration!;
}

function resource(environmentId: string) {
  return sqlite
    .prepare(
      "SELECT incarnation,state,provider_ref AS providerRef FROM environment_resource WHERE environment_id=? ORDER BY incarnation DESC LIMIT 1",
    )
    .get(environmentId) as { incarnation: number; state: string; providerRef: string } | undefined;
}

function resourceRef(environmentId: string) {
  const row = resource(environmentId);
  assert.ok(row, "资源必须存在");
  return JSON.parse(row.providerRef) as {
    containerId: string;
    containerName: string;
    volumeName: string;
    browserVolume: string | null;
  };
}

function fakeDocker(args: string[]): string {
  return execFileSync(process.env.SPROUT_DOCKER_BIN!, args, {
    encoding: "utf8",
    env: process.env,
  }).trim();
}

function calls(): string[][] {
  if (!existsSync(join(dockerState, "calls.jsonl"))) return [];
  return readFileSync(join(dockerState, "calls.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { argv: string[] }).argv);
}

function createCall(containerName: string): string[] {
  const call = calls().find((argv) => argv[0] === "container" && argv.includes(containerName));
  assert.ok(call, `未找到 ${containerName} 的 create 调用`);
  return call;
}

type FakeContainer = {
  running: boolean;
  network: string;
  mounts: Array<{ Type: string; Name: string; Destination: string; RW: boolean }>;
};

function fakeContainer(containerId: string): FakeContainer {
  return JSON.parse(
    readFileSync(join(dockerState, "containers", `${containerId}.json`), "utf8"),
  ) as FakeContainer;
}

function fakeProcessFiles(containerId: string): string[] {
  const dir = join(dockerState, "procs", containerId);
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
}

function runtimeRootHostPath(containerId: string, environmentId: string): string {
  return join(dockerState, "tmp", containerId, "sprout-browser", environmentId);
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value)}\n`);
}

function metadataFor(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    protocolVersion: BROWSER_HOST_PROTOCOL_VERSION,
    platform: "linux",
    arch: TEST_ARCH,
    hostVersion: APP_VERSION,
    browserVersion: BROWSER_VERSION,
    paths: {
      node: "bin/node",
      entry: "dist/browser-host/main.js",
      executable: "chrome/chrome-headless-shell",
    },
    ...overrides,
  };
}

type HostScriptOptions = {
  environmentId: string;
  mode?: "ok" | "error" | "setup";
  protocolVersion?: number;
  reportedEnvironmentId?: string;
  reportedHostVersion?: string;
  reportedBrowserVersion?: string;
  reportedPlatform?: string;
  reportedArch?: string;
  reportedServerEpoch?: string;
};

function hostScript(options: HostScriptOptions): string {
  const config = {
    mode: options.mode ?? "ok",
    protocolVersion: options.protocolVersion ?? BROWSER_HOST_PROTOCOL_VERSION,
    environmentId: options.reportedEnvironmentId ?? options.environmentId,
    hostVersion: options.reportedHostVersion,
    browserVersion: options.reportedBrowserVersion ?? BROWSER_VERSION,
    platform: options.reportedPlatform ?? "linux",
    arch: options.reportedArch ?? TEST_ARCH,
    serverEpoch: options.reportedServerEpoch,
  };
  return `const { createInterface } = require("node:readline");
const args = process.argv.slice(2);
function arg(flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}
const config = ${JSON.stringify(config)};
const environmentId = arg("--environment-id");
const hostVersion = arg("--host-version");
const serverEpoch = arg("--server-epoch");
const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
if (config.mode === "setup") {
  write({ type: "setup", setup: { need: "libraries", command: "sprout-worker browser setup" } });
  process.exit(0);
}
const reportedEpoch = config.serverEpoch ?? serverEpoch;
write({
  type: "hello",
  hello: {
    protocolVersion: config.protocolVersion,
    environmentId: config.environmentId ?? environmentId,
    hostVersion: config.hostVersion ?? hostVersion,
    browserVersion: config.browserVersion,
    platform: config.platform,
    arch: config.arch,
    ...(reportedEpoch === undefined ? {} : { serverEpoch: reportedEpoch }),
    supportedOperations: ["status", "navigate"]
  }
});
const reader = createInterface({ input: process.stdin });
reader.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.type === "shutdown") process.exit(0);
  if (message.type !== "request") return;
  const request = message.request;
  if (config.mode === "error") {
    write({
      type: "response",
      response: {
        clientId: "fake-host",
        connectionId: "stdio",
        requestId: request.requestId,
        ok: false,
        error: { _tag: "BrowserAutomationExecutionError", message: "container fake failure", detail: { reason: "fake-remote" } }
      }
    });
    return;
  }
  let resolvedUrl = null;
  if (request.operation === "navigate" && request.input?.target?.kind === "environment-port") {
    const target = request.input.target;
    const protocol = target.protocol ?? "http";
    const path = target.path === undefined ? "/" : target.path.startsWith("/") ? target.path : "/" + target.path;
    resolvedUrl = protocol + "://localhost:" + target.port + path;
  }
  write({
    type: "response",
    response: {
      clientId: "fake-host",
      connectionId: "stdio",
      requestId: request.requestId,
      ok: true,
      result: { operation: request.operation, environmentId: request.environmentId, resolvedUrl, pid: process.pid }
    }
  });
});
`;
}

function writeLayout(
  layoutRoot: string,
  options: { environmentId: string } & HostScriptOptions = { environmentId: "env_default" },
): void {
  mkdirSync(join(layoutRoot, "bin"), { recursive: true });
  mkdirSync(join(layoutRoot, "dist", "browser-host"), { recursive: true });
  mkdirSync(join(layoutRoot, "chrome"), { recursive: true });
  mkdirSync(join(layoutRoot, "node_modules", "playwright-core"), { recursive: true });
  writeJson(join(layoutRoot, "metadata.json"), metadataFor());
  writeJson(join(layoutRoot, "node_modules", "playwright-core", "package.json"), {
    name: "playwright-core",
    version: "0.0.0",
    main: "index.js",
  });
  writeFileSync(
    join(layoutRoot, "node_modules", "playwright-core", "index.js"),
    "module.exports = {};\n",
  );
  const nodePath = join(layoutRoot, "bin", "node");
  writeFileSync(nodePath, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  chmodSync(nodePath, 0o755);
  const entryPath = join(layoutRoot, "dist", "browser-host", "main.js");
  writeFileSync(entryPath, hostScript(options));
  const executablePath = join(layoutRoot, "chrome", "chrome-headless-shell");
  writeFileSync(executablePath, "#!/bin/sh\nexit 0\n");
  chmodSync(executablePath, 0o755);
}

const imageRoot = join(dockerState, "image-root");

function prepareImageLayout(
  environmentId: string,
  options: HostScriptOptions = { environmentId },
): void {
  rmSync(imageRoot, { recursive: true, force: true });
  writeLayout(imageRoot, { ...options, environmentId });
}

function createBrowserVolume(name: string, environmentId: string): void {
  fakeDocker([
    "volume",
    "create",
    "--label",
    "sprout.browser=true",
    "--label",
    `sprout.browser.protocol=${BROWSER_HOST_PROTOCOL_VERSION}`,
    name,
  ]);
  writeLayout(join(dockerState, "volumes", name), { environmentId });
}

function browserRequest(
  target: Focus,
  overrides: Partial<BrowserAutomationRequest> = {},
): BrowserAutomationRequest {
  return {
    requestId: newId(ID_PREFIXES.request),
    environmentId: target.environmentId,
    chatId: target.chatId,
    agentSessionId: "browser-test-session",
    generation: 1,
    serverEpoch: bootId,
    operation: "navigate",
    input: { target: { kind: "environment-port", port: 3_000, path: "api" } },
    timeoutMs: 8_000,
    ...overrides,
  };
}

function codeIs(code: string) {
  return (error: unknown) => (error as { code?: string }).code === code;
}

async function waitUntilStopped(client: ContainerBrowserHostClient): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (client.running && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(client.running, false);
}

test("fixed digest image BrowserHost runs in container and resolves localhost dev targets", async () => {
  prepareImageLayout("pending");
  const value = seed("container-browser-image");
  const generation = acquire(value, 0);
  writeLayout(imageRoot, { environmentId: value.environmentId });
  const ref = resourceRef(value.environmentId);

  const capability = containerBrowserCapability(value.projectId, value.environmentId);
  assert.equal(capability.state, "ready");
  if (capability.state !== "ready") return;
  assert.equal(capability.containerId, ref.containerId);
  assert.equal(capability.runtimeRoot, `/tmp/sprout-browser/${value.environmentId}`);
  assert.equal(capability.nodePath, "/opt/sprout-browser/bin/node");
  assert.equal(capability.executablePath, "/opt/sprout-browser/chrome/chrome-headless-shell");

  const client = browserHostForEnvironment(value.environmentId);
  assert.ok(client instanceof ContainerBrowserHostClient);
  const before = calls().length;
  const request = browserRequest(value);
  const result = (await client.request(request)) as {
    operation: string;
    environmentId: string;
    resolvedUrl: string;
  };
  assert.equal(result.operation, "navigate");
  assert.equal(result.environmentId, value.environmentId);
  assert.equal(
    result.resolvedUrl,
    resolveBrowserTarget({ kind: "environment-port", port: 3_000, path: "api" }),
  );
  assert.equal(result.resolvedUrl, "http://localhost:3000/api");
  assert.equal(existsSync(runtimeRootHostPath(ref.containerId, value.environmentId)), true);
  const spawned = calls()
    .slice(before)
    .find((argv) => argv[0] === "exec" && argv.includes("-i"));
  assert.ok(spawned);
  assert.ok(spawned.includes("--workdir"));
  assert.equal(spawned[spawned.indexOf("--workdir") + 1], "/workspace");
  assert.ok(spawned.includes(ref.containerId));
  assert.ok(spawned.includes("/opt/sprout-browser/bin/node"));
  assert.ok(spawned.includes("/opt/sprout-browser/dist/browser-host/main.js"));
  assert.ok(spawned.includes("--runtime-root"));
  assert.equal(
    spawned[spawned.indexOf("--runtime-root") + 1],
    `/tmp/sprout-browser/${value.environmentId}`,
  );
  assert.ok(spawned.includes("--no-install"));
  assert.ok(spawned.includes("--sandbox-disable"));
  assert.equal(
    spawned.some((entry) => ["curl", "wget", "npm", "npx", "apt-get", "docker"].includes(entry)),
    false,
  );

  const hello = await client.restart();
  assert.equal(hello.environmentId, value.environmentId);
  const second = (await client.request(browserRequest(value))) as { resolvedUrl: string };
  assert.equal(second.resolvedUrl, "http://localhost:3000/api");
  const hostSpawns = calls()
    .slice(before)
    .filter(
      (argv) =>
        argv[0] === "exec" &&
        argv.includes("-i") &&
        argv.includes("/opt/sprout-browser/dist/browser-host/main.js"),
    );
  assert.equal(hostSpawns.length, 2);

  await client.close();
  assert.deepEqual(fakeProcessFiles(ref.containerId), []);
  assert.equal(existsSync(runtimeRootHostPath(ref.containerId, value.environmentId)), false);
  release(value, generation);
});

test("preloaded read-only browser volume works with network none and no host mounts", async () => {
  rmSync(imageRoot, { recursive: true, force: true });
  const hostOnlyPath = join(root, "host-only-secret.txt");
  writeFileSync(hostOnlyPath, "host secret");
  const callsStart = calls().length;
  const volumeName = `sprout-browser-${randomBytes(4).toString("hex")}`;
  const volumeLayout = join(dockerState, "volumes", volumeName);
  const value = seed("container-browser-volume", { browserVolume: volumeName, network: "none" });
  fakeDocker([
    "volume",
    "create",
    "--label",
    "sprout.browser=true",
    "--label",
    `sprout.browser.protocol=${BROWSER_HOST_PROTOCOL_VERSION}`,
    volumeName,
  ]);
  writeLayout(volumeLayout, { environmentId: value.environmentId });
  const generation = acquire(value, 0);
  const ref = resourceRef(value.environmentId);
  assert.equal(ref.browserVolume, volumeName);
  const cap = containerBrowserCapability(value.projectId, value.environmentId);
  assert.equal(cap.state, "ready");

  const call = createCall(ref.containerName);
  const mounts = call
    .map((entry, index) => (entry === "--mount" ? call[index + 1] : null))
    .filter((entry): entry is string => entry !== null);
  assert.equal(mounts.length, 2);
  assert.equal(mounts[0], `type=volume,source=${ref.volumeName},target=/workspace`);
  assert.equal(mounts[1], `type=volume,source=${volumeName},target=/opt/sprout-browser,readonly`);
  assert.equal(
    mounts.some((mount) => mount.includes("type=bind")),
    false,
  );
  assert.equal(
    mounts.some((mount) => mount.includes("source=/")),
    false,
  );
  assert.equal(call.includes("-v"), false);
  assert.equal(call.includes("--privileged"), false);
  assert.equal(call[call.indexOf("--network") + 1], "none");
  assert.equal(call[call.indexOf("--tmpfs") + 1], "/tmp:rw,noexec,nosuid,size=256m");
  assert.equal(
    call.some((entry) => entry.includes(root) || entry.includes(hostOnlyPath)),
    false,
  );

  const container = fakeContainer(ref.containerId);
  assert.equal(container.network, "none");
  assert.equal(container.mounts.length, 2);
  assert.equal(
    container.mounts.every((mount) => mount.Type === "volume"),
    true,
  );
  assert.equal(
    container.mounts.find((mount) => mount.Destination === "/opt/sprout-browser")?.RW,
    false,
  );

  const client = containerBrowserHostForEnvironment(value.environmentId);
  const before = calls().length;
  const result = (await client.request(browserRequest(value))) as { resolvedUrl: string };
  assert.equal(result.resolvedUrl, "http://localhost:3000/api");
  assert.equal(
    calls()
      .slice(before)
      .filter((argv) => argv[0] === "exec" && argv.includes("-i")).length,
    1,
  );
  assert.equal(existsSync(volumeLayout), true);
  const lifecycle = calls().slice(callsStart);
  assert.equal(
    lifecycle.some(
      (argv) =>
        ["pull", "build", "commit"].includes(argv[0] ?? "") ||
        (argv[0] === "image" && argv[1] === "pull") ||
        argv.some((entry) => ["curl", "wget", "npm", "npx", "apt-get"].includes(entry)),
    ),
    false,
  );
  await client.close();
  assert.equal(existsSync(volumeLayout), true);
  assert.deepEqual(fakeProcessFiles(ref.containerId), []);
  release(value, generation);
  assert.equal(existsSync(join(dockerState, "volumes", `${volumeName}.json`)), true);
});

test("missing browser layer reports unavailable and browser requests do not launch a host", async () => {
  rmSync(imageRoot, { recursive: true, force: true });
  const value = seed("container-browser-missing-layout");
  const generation = acquire(value, 0);
  const ref = resourceRef(value.environmentId);

  const capability = containerBrowserCapability(value.projectId, value.environmentId);
  assert.equal(capability.state, "unavailable");
  if (capability.state !== "unavailable") return;
  assert.equal(capability.reason, "not_installed");
  assert.match(capability.message, /opt\/sprout-browser\/metadata.json/);

  const client = browserHostForEnvironment(value.environmentId);
  assert.ok(client instanceof ContainerBrowserHostClient);
  const before = calls().length;
  await assert.rejects(
    client.request(browserRequest(value)),
    (error: unknown) =>
      error instanceof BrowserHostUnavailableError &&
      /unavailable \(not_installed\)/.test(error.message),
  );
  assert.equal(
    calls()
      .slice(before)
      .some((argv) => argv[0] === "exec" && argv.includes("-i")),
    false,
  );
  assert.deepEqual(fakeProcessFiles(ref.containerId), []);
  assert.equal(existsSync(runtimeRootHostPath(ref.containerId, value.environmentId)), false);
  await client.close();
  release(value, generation);
});

test("capability validates metadata protocol platform arch version and file access", () => {
  rmSync(imageRoot, { recursive: true, force: true });
  const value = seed("container-browser-metadata");
  const generation = acquire(value, 0);
  writeLayout(imageRoot, { environmentId: value.environmentId });
  const ref = resourceRef(value.environmentId);
  assert.equal(containerBrowserCapability(value.projectId, value.environmentId).state, "ready");

  const metadataPath = join(imageRoot, "metadata.json");
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ protocolVersion: 999 }, "protocol_mismatch"],
    [{ platform: "darwin" }, "unsupported_platform"],
    [{ arch: OTHER_ARCH }, "unsupported_arch"],
    [{ hostVersion: "0.0.0" }, "version_mismatch"],
    [{ browserVersion: "0.0.0" }, "version_mismatch"],
  ];
  for (const [override, reason] of cases) {
    writeJson(metadataPath, metadataFor(override));
    const capability = containerBrowserCapability(value.projectId, value.environmentId);
    assert.equal(capability.state, "unavailable");
    if (capability.state === "unavailable") assert.equal(capability.reason, reason);
  }
  writeJson(metadataPath, metadataFor());
  chmodSync(metadataPath, 0o000);
  const unreadable = containerBrowserCapability(value.projectId, value.environmentId);
  assert.equal(unreadable.state, "unavailable");
  if (unreadable.state === "unavailable") {
    assert.equal(unreadable.reason, "start_failed");
    assert.match(unreadable.message, /not readable/);
  }
  chmodSync(metadataPath, 0o644);

  rmSync(join(imageRoot, "dist", "browser-host", "main.js"));
  const missingEntry = containerBrowserCapability(value.projectId, value.environmentId);
  assert.equal(missingEntry.state, "unavailable");
  if (missingEntry.state === "unavailable") assert.equal(missingEntry.reason, "not_installed");

  writeLayout(imageRoot, { environmentId: value.environmentId });
  rmSync(join(imageRoot, "node_modules"), { recursive: true, force: true });
  const missingDependency = containerBrowserCapability(value.projectId, value.environmentId);
  assert.equal(missingDependency.state, "unavailable");
  if (missingDependency.state === "unavailable") {
    assert.equal(missingDependency.reason, "not_installed");
    assert.match(missingDependency.message, /playwright-core/);
  }
  writeLayout(imageRoot, { environmentId: value.environmentId });
  rmSync(join(imageRoot, "chrome", "chrome-headless-shell"));
  const missingExecutable = containerBrowserCapability(value.projectId, value.environmentId);
  assert.equal(missingExecutable.state, "unavailable");
  if (missingExecutable.state === "unavailable") {
    assert.equal(missingExecutable.reason, "not_installed");
  }
  assert.equal(containerHealth(value.projectId, value.environmentId).state, "ready");
  assert.ok(ref.containerId);
  release(value, generation);
});

test("missing image and invalid or missing browser volumes are rejected or unavailable", () => {
  rmSync(imageRoot, { recursive: true, force: true });
  const imageValue = seed("container-browser-missing-image");
  const imageGeneration = acquire(imageValue, 0);
  writeLayout(imageRoot, { environmentId: imageValue.environmentId });
  assert.equal(
    containerBrowserCapability(imageValue.projectId, imageValue.environmentId).state,
    "ready",
  );
  try {
    process.env.SPROUT_FAKE_DOCKER_MISSING_IMAGE = "1";
    const missingImage = containerBrowserCapability(imageValue.projectId, imageValue.environmentId);
    assert.equal(missingImage.state, "unavailable");
    if (missingImage.state === "unavailable") {
      assert.equal(missingImage.reason, "not_installed");
      assert.match(missingImage.message, /image is unavailable/);
    }
  } finally {
    delete process.env.SPROUT_FAKE_DOCKER_MISSING_IMAGE;
  }
  release(imageValue, imageGeneration);

  const volumeName = `sprout-browser-${randomBytes(4).toString("hex")}`;
  const volumeValue = seed("container-browser-bad-volume", { browserVolume: volumeName });
  const volumeLayout = join(dockerState, "volumes", volumeName);
  createBrowserVolume(volumeName, volumeValue.environmentId);
  const volumeGeneration = acquire(volumeValue, 0);
  assert.equal(
    containerBrowserCapability(volumeValue.projectId, volumeValue.environmentId).state,
    "ready",
  );

  fakeDocker(["volume", "rm", volumeName]);
  const missingVolume = containerBrowserCapability(
    volumeValue.projectId,
    volumeValue.environmentId,
  );
  assert.equal(missingVolume.state, "unavailable");
  if (missingVolume.state === "unavailable") {
    assert.equal(missingVolume.reason, "not_installed");
    assert.match(missingVolume.message, /does not exist/);
  }

  fakeDocker(["volume", "create", volumeName]);
  writeLayout(volumeLayout, { environmentId: volumeValue.environmentId });
  const missingLabels = containerBrowserCapability(
    volumeValue.projectId,
    volumeValue.environmentId,
  );
  assert.equal(missingLabels.state, "unavailable");
  if (missingLabels.state === "unavailable") {
    assert.equal(missingLabels.reason, "start_failed");
    assert.match(missingLabels.message, /missing label/);
  }

  const volumeMetaPath = join(dockerState, "volumes", `${volumeName}.json`);
  writeJson(volumeMetaPath, {
    Name: volumeName,
    Driver: "host-driver",
    Labels: {
      "sprout.browser": "true",
      "sprout.browser.protocol": String(BROWSER_HOST_PROTOCOL_VERSION),
    },
    Mountpoint: volumeLayout,
  });
  const wrongDriver = containerBrowserCapability(volumeValue.projectId, volumeValue.environmentId);
  assert.equal(wrongDriver.state, "unavailable");
  if (wrongDriver.state === "unavailable") {
    assert.equal(wrongDriver.reason, "start_failed");
    assert.match(wrongDriver.message, /local Docker driver/);
  }

  writeJson(volumeMetaPath, {
    Name: volumeName,
    Driver: "local",
    Labels: {
      "sprout.browser": "true",
      "sprout.browser.protocol": String(BROWSER_HOST_PROTOCOL_VERSION),
    },
    Mountpoint: volumeLayout,
  });
  chmodSync(join(volumeLayout, "metadata.json"), 0o000);
  const unreadableVolume = containerBrowserCapability(
    volumeValue.projectId,
    volumeValue.environmentId,
  );
  assert.equal(unreadableVolume.state, "unavailable");
  if (unreadableVolume.state === "unavailable") {
    assert.equal(unreadableVolume.reason, "start_failed");
    assert.match(unreadableVolume.message, /not readable/);
  }
  chmodSync(join(volumeLayout, "metadata.json"), 0o644);
  assert.equal(
    containerBrowserCapability(volumeValue.projectId, volumeValue.environmentId).state,
    "ready",
  );
  release(volumeValue, volumeGeneration);

  const unsafeValue = seed("container-browser-unsafe-setting");
  for (const unsafe of ["../escape", "/var/run/docker.sock", "name:host", "bad name"]) {
    setSettings(unsafeValue.projectId, { browserVolume: unsafe });
    assert.throws(() => acquire(unsafeValue, 0), codeIs("conflict"));
    assert.equal(resource(unsafeValue.environmentId), undefined);
  }

  const absentVolumeValue = seed("container-browser-absent-volume");
  setSettings(absentVolumeValue.projectId, { browserVolume: "missing-browser-volume" });
  assert.throws(() => acquire(absentVolumeValue, 0), codeIs("conflict"));
  assert.equal(resource(absentVolumeValue.environmentId), undefined);

  const unlabeledName = `sprout-browser-${randomBytes(4).toString("hex")}`;
  fakeDocker(["volume", "create", unlabeledName]);
  const unlabeledValue = seed("container-browser-unlabeled-volume");
  setSettings(unlabeledValue.projectId, { browserVolume: unlabeledName });
  assert.throws(() => acquire(unlabeledValue, 0), codeIs("conflict"));
  assert.equal(resource(unlabeledValue.environmentId), undefined);
});

test("container BrowserHost maps setup, unavailable and remote errors consistently", async () => {
  rmSync(imageRoot, { recursive: true, force: true });
  const value = seed("container-browser-errors");
  const generation = acquire(value, 0);
  const ref = resourceRef(value.environmentId);
  const entryPath = join(imageRoot, "dist", "browser-host", "main.js");

  writeLayout(imageRoot, { environmentId: value.environmentId });
  const mismatchCases: Array<[HostScriptOptions, RegExp]> = [
    [{ environmentId: value.environmentId, protocolVersion: 999 }, /protocol 999/],
    [
      { environmentId: value.environmentId, reportedEnvironmentId: newId(ID_PREFIXES.environment) },
      /different environment/,
    ],
    [{ environmentId: value.environmentId, reportedHostVersion: "0.0.0" }, /host version/],
    [{ environmentId: value.environmentId, reportedBrowserVersion: "0.0.0" }, /browser version/],
    [{ environmentId: value.environmentId, reportedPlatform: "darwin" }, /platform/],
    [{ environmentId: value.environmentId, reportedArch: OTHER_ARCH }, /platform/],
    [
      { environmentId: value.environmentId, reportedServerEpoch: newId(ID_PREFIXES.boot) },
      /server epoch/,
    ],
  ];
  for (const [options, pattern] of mismatchCases) {
    writeFileSync(entryPath, hostScript({ ...options, environmentId: value.environmentId }));
    const client = new ContainerBrowserHostClient({
      environmentId: value.environmentId,
      serverEpoch: bootId,
      startupTimeoutMs: 5_000,
      stopTimeoutMs: 500,
    });
    await assert.rejects(
      client.start(),
      (error: unknown) =>
        error instanceof BrowserHostUnavailableError && pattern.test(error.message),
    );
    await waitUntilStopped(client);
    assert.deepEqual(fakeProcessFiles(ref.containerId), []);
    assert.equal(existsSync(runtimeRootHostPath(ref.containerId, value.environmentId)), false);
    await client.close();
  }

  writeFileSync(entryPath, hostScript({ environmentId: value.environmentId, mode: "setup" }));
  const setupClient = new ContainerBrowserHostClient({
    environmentId: value.environmentId,
    serverEpoch: bootId,
    stopTimeoutMs: 500,
  });
  await assert.rejects(
    setupClient.start(),
    (error: unknown) => error instanceof BrowserHostSetupRequiredError,
  );
  assert.equal(existsSync(runtimeRootHostPath(ref.containerId, value.environmentId)), false);
  await setupClient.close();

  writeFileSync(entryPath, hostScript({ environmentId: value.environmentId, mode: "error" }));
  const remoteClient = new ContainerBrowserHostClient({
    environmentId: value.environmentId,
    serverEpoch: bootId,
    stopTimeoutMs: 500,
  });
  await assert.rejects(
    remoteClient.request(browserRequest(value)),
    (error: unknown) =>
      error instanceof BrowserHostRemoteError &&
      error._tag === "BrowserAutomationExecutionError" &&
      error.message === "container fake failure" &&
      JSON.stringify(error.detail) === JSON.stringify({ reason: "fake-remote" }),
  );
  await remoteClient.close();
  assert.deepEqual(fakeProcessFiles(ref.containerId), []);
  assert.equal(existsSync(runtimeRootHostPath(ref.containerId, value.environmentId)), false);
  release(value, generation);
});

test("container release stops BrowserHost and cleans runtime roots without orphans", async () => {
  rmSync(imageRoot, { recursive: true, force: true });
  const value = seed("container-browser-release");
  const generation = acquire(value, 0);
  writeLayout(imageRoot, { environmentId: value.environmentId });
  const ref = resourceRef(value.environmentId);
  const client = browserHostForEnvironment(value.environmentId);
  assert.ok(client instanceof ContainerBrowserHostClient);
  const result = (await client.request(browserRequest(value))) as { resolvedUrl: string };
  assert.equal(result.resolvedUrl, "http://localhost:3000/api");
  assert.equal(client.running, true);
  assert.equal(existsSync(runtimeRootHostPath(ref.containerId, value.environmentId)), true);
  assert.ok(fakeProcessFiles(ref.containerId).length > 0);

  release(value, generation);
  assert.equal(client.running, false);
  assert.deepEqual(fakeProcessFiles(ref.containerId), []);
  assert.equal(existsSync(runtimeRootHostPath(ref.containerId, value.environmentId)), false);
  assert.equal(existsSync(join(dockerState, "containers", `${ref.containerId}.json`)), true);
  assert.equal(fakeContainer(ref.containerId).running, false);
  assert.equal(existsSync(join(dockerState, "volumes", `${ref.volumeName}.json`)), true);
  assert.equal(resource(value.environmentId)!.state, "retained");
});

test("broker and server close hooks stop container BrowserHost clients", async () => {
  rmSync(imageRoot, { recursive: true, force: true });
  const brokerValue = seed("container-browser-broker-close");
  const brokerGeneration = acquire(brokerValue, 0);
  writeLayout(imageRoot, { environmentId: brokerValue.environmentId });
  const brokerRef = resourceRef(brokerValue.environmentId);
  const brokerClient = browserHostForEnvironment(brokerValue.environmentId);
  assert.ok(brokerClient instanceof ContainerBrowserHostClient);
  await brokerClient.request(browserRequest(brokerValue));
  const broker = new BrowserBroker({
    currentServerEpoch: () => bootId,
    hostForEnvironment: (environmentId) => browserHostForEnvironment(environmentId),
  });
  const tracked = (broker as unknown as { hostFor(id: string): unknown }).hostFor(
    brokerValue.environmentId,
  );
  assert.equal(tracked, brokerClient);
  await broker.closeEnvironment(brokerValue.environmentId);
  assert.equal(brokerClient.running, false);
  assert.deepEqual(fakeProcessFiles(brokerRef.containerId), []);
  assert.equal(
    existsSync(runtimeRootHostPath(brokerRef.containerId, brokerValue.environmentId)),
    false,
  );
  await broker.close();
  release(brokerValue, brokerGeneration);

  const shutdownValue = seed("container-browser-server-close");
  const shutdownGeneration = acquire(shutdownValue, 0);
  writeLayout(imageRoot, { environmentId: shutdownValue.environmentId });
  const shutdownRef = resourceRef(shutdownValue.environmentId);
  const shutdownClient = browserHostForEnvironment(shutdownValue.environmentId);
  assert.ok(shutdownClient instanceof ContainerBrowserHostClient);
  await shutdownClient.request(browserRequest(shutdownValue));
  await closeAllContainerBrowserHosts();
  assert.equal(shutdownClient.running, false);
  assert.deepEqual(fakeProcessFiles(shutdownRef.containerId), []);
  assert.equal(
    existsSync(runtimeRootHostPath(shutdownRef.containerId, shutdownValue.environmentId)),
    false,
  );
  release(shutdownValue, shutdownGeneration);
});

test("legacy provider refs default browserVolume to null and cleanup ignores stale host pids", async () => {
  rmSync(imageRoot, { recursive: true, force: true });
  const value = seed("container-browser-legacy");
  const generation = acquire(value, 0);
  writeLayout(imageRoot, { environmentId: value.environmentId });
  const ref = resourceRef(value.environmentId);
  const row = sqlite
    .prepare(
      "SELECT provider_ref FROM environment_resource WHERE environment_id=? AND state!='destroyed'",
    )
    .get(value.environmentId) as { provider_ref: string };
  const legacy = JSON.parse(row.provider_ref) as Record<string, unknown>;
  delete legacy.browserVolume;
  sqlite
    .prepare(
      "UPDATE environment_resource SET provider_ref=? WHERE environment_id=? AND state!='destroyed'",
    )
    .run(JSON.stringify(legacy), value.environmentId);
  assert.equal(containerBrowserCapability(value.projectId, value.environmentId).state, "ready");

  const runtimeRoot = runtimeRootHostPath(ref.containerId, value.environmentId);
  mkdirSync(runtimeRoot, { recursive: true });
  const unrelated = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
    stdio: "ignore",
  });
  try {
    const record = join(dockerState, "procs", ref.containerId, `${unrelated.pid}.json`);
    writeFileSync(record, JSON.stringify({ pid: unrelated.pid, command: "unrelated-process" }));
    writeFileSync(join(runtimeRoot, "host.pid"), `${unrelated.pid}\n`);
    cleanupContainerBrowserRuntimeSync(ref.containerId, value.environmentId);
    assert.equal(existsSync(runtimeRoot), false);
    process.kill(unrelated.pid!, 0);
    rmSync(record, { force: true });
  } finally {
    unrelated.kill("SIGKILL");
  }
  release(value, generation);
});
