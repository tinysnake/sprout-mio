import { afterAll, expect, it } from "vite-plus/test";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startModelFixture } from "../scripts/verify/lib/model-fixture.mjs";

const root = resolve(import.meta.dirname, "..");
const directory = mkdtempSync(join(tmpdir(), "project-extension-runner-"));
const extensionDir = join(directory, "extension");
mkdirSync(extensionDir, { recursive: true });
writeFileSync(
  join(extensionDir, "package.json"),
  JSON.stringify({ name: "probe-ext", version: "1.0.0", keywords: ["pi-extension"] }),
);
writeFileSync(
  join(extensionDir, "index.js"),
  'export default function (pi) { pi.registerTool({ name: "probe_extension_tool", label: "Probe", description: "probe", parameters: {}, execute: async () => ({ content: [] }) }); }\n',
);

const fixture = await startModelFixture({ privateDir: directory });
const runnerPath = join(root, "scripts/pi-host-runner.mjs");

afterAll(async () => {
  await fixture.close();
  rmSync(directory, { recursive: true, force: true });
});

async function openSide(side: "chat" | "working", options: { projectMcpConfigPath?: string } = {}) {
  const child = spawn(process.execPath, ["--import", "tsx", runnerPath], {
    cwd: root,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, PI_TELEMETRY: "0" },
  });
  let stderr = "";
  let buffer = "";
  const events: Record<string, any>[] = [];
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const raw = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try {
        events.push(JSON.parse(raw));
      } catch {}
    }
  });
  const waitFor = (type: string) =>
    new Promise<Record<string, any>>((accept, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const event = events.find((item) => item.type === type);
        const failure = events.find((item) => item.type === "failure");
        if (event) {
          clearInterval(timer);
          accept(event);
        } else if (failure) {
          clearInterval(timer);
          reject(new Error(JSON.stringify(failure) + stderr));
        } else if (Date.now() - started > 20000) {
          clearInterval(timer);
          reject(new Error(`timed out waiting for ${type}: ${stderr}`));
        }
      }, 20);
    });
  const exited = new Promise<void>((accept) => child.once("exit", () => accept()));
  try {
    child.stdin.write(
      JSON.stringify({
        type: "open",
        side,
        id: "run_00000000",
        instanceId: "ins_00000000",
        sessionId: randomUUID(),
        sessionDirectory: join(directory, "sessions"),
        cwd: directory,
        agentDir: fixture.agentDir,
        profileDir: fixture.profileDir,
        providerDir: fixture.profileDir,
        extensionPath: join(root, "pi/sprout-extension.ts"),
        purpose: side === "chat" ? "assistant" : "worker",
        situation: side === "chat" ? undefined : { kind: "dm_worker" },
        projectContext: { kind: "coding" },
        resources: { kind: "disabled" },
        projectExtensions: [extensionDir],
        ...(options.projectMcpConfigPath
          ? { projectMcpConfigPath: options.projectMcpConfigPath }
          : {}),
        profile: {
          id: "cfg_00000000-0000-4000-8000-000000000000",
          name: "Probe",
          persona: "Probe persona.",
          harness: "pi",
          model: fixture.model("status"),
          updatedAt: "2026-10-24T00:00:00.000Z",
        },
        remote: {
          endpoint: "http://127.0.0.1:1/api/remote/agent",
          secret: randomBytes(32).toString("base64url"),
          projectId: "prj_00000000",
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
      }) + "\n",
    );
    const ready = await waitFor("ready");
    child.stdin.write(JSON.stringify({ type: "close", id: "run_00000000" }) + "\n");
    await exited;
    return ready.snapshot as {
      tools: string[];
      registeredTools?: string[];
      extensions: string[];
    };
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

it("declares configured Project extension tools only for working sessions", async () => {
  const working = await openSide("working");
  expect(working.extensions).toContain(extensionDir);
  expect(working.tools).toContain("probe_extension_tool");

  const chat = await openSide("chat");
  expect(chat.extensions).not.toContain(extensionDir);
  expect(chat.tools).not.toContain("probe_extension_tool");
}, 60000);

it("loads Project MCP config into working sessions only", async () => {
  const mcpDir = join(directory, "mcp");
  mkdirSync(mcpDir, { recursive: true });
  const mcpConfigPath = join(mcpDir, "mcp.json");
  writeFileSync(
    mcpConfigPath,
    JSON.stringify({
      mcpServers: {
        fixture: {
          command: process.execPath,
          args: [join(root, "tests/fixtures/mcp-surface-server.mjs")],
          exposure: "direct",
        },
      },
    }),
  );
  const working = await openSide("working", { projectMcpConfigPath: mcpConfigPath });
  expect(working.extensions).toContain("mcp");
  const chat = await openSide("chat", { projectMcpConfigPath: mcpConfigPath });
  expect(chat.extensions).not.toContain("mcp");
}, 60000);
