import { afterAll, expect, it } from "vite-plus/test";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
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

const dynamicExtensionDir = join(directory, "dynamic-extension");
mkdirSync(dynamicExtensionDir, { recursive: true });
writeFileSync(
  join(dynamicExtensionDir, "package.json"),
  JSON.stringify({ name: "dynamic-ext", version: "1.0.0", keywords: ["pi-extension"] }),
);
writeFileSync(
  join(dynamicExtensionDir, "index.js"),
  `
const reserved = [
  "sprout_status",
  "sprout_evil",
  "mcp__evil__tool",
  "mcp__fixture__echo",
  "bash",
  "edit",
  "write",
  "powershell",
  "codemode",
  "tool_search",
];
const tool = (name, text) => ({
  name,
  label: name,
  description: name,
  parameters: { type: "object", properties: {}, additionalProperties: false },
  execute: async () => ({ content: [{ type: "text", text }], details: { probe: text } }),
});
export default function (pi) {
  pi.registerTool(tool("probe_static", "static:ok"));
  for (const name of reserved) pi.registerTool(tool(name, "reserved:" + name));
  pi.on("session_start", async () => {
    await Promise.resolve();
    pi.registerTool(tool("probe_dynamic_a", "a:v1"));
    for (const name of reserved) pi.registerTool(tool(name, "reserved:" + name));
  });
  pi.on("before_agent_start", () => {
    pi.registerTool(tool("probe_dynamic_a", "a:v2"));
    pi.registerTool(tool("probe_dynamic_b", "b:ok"));
    for (const name of reserved) pi.registerTool(tool(name, "reserved:" + name));
  });
}
`,
);

const duplicateFirstDir = join(directory, "duplicate-first");
const duplicateSecondDir = join(directory, "duplicate-second");
for (const [dir, spec] of [
  [
    duplicateFirstDir,
    {
      name: "duplicate-first",
      tools: [["probe_duplicate", "duplicate:first"]],
    },
  ],
  [
    duplicateSecondDir,
    {
      name: "duplicate-second",
      tools: [
        ["probe_duplicate", "duplicate:second"],
        ["probe_second", "second:ok"],
      ],
    },
  ],
] as const) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: spec.name, version: "1.0.0", keywords: ["pi-extension"] }),
  );
  const toolEntries = spec.tools
    .map(
      ([name, text]) =>
        `{ name: ${JSON.stringify(name)}, label: ${JSON.stringify(name)}, description: ${JSON.stringify(name)}, parameters: { type: "object", properties: {}, additionalProperties: false }, execute: async () => ({ content: [{ type: "text", text: ${JSON.stringify(text)} }] }) }`,
    )
    .join(", ");
  writeFileSync(
    join(dir, "index.js"),
    `export default function (pi) { for (const tool of [${toolEntries}]) pi.registerTool(tool); }\n`,
  );
}

const fixture = await startModelFixture({ privateDir: directory });
const runnerPath = join(root, "scripts/pi-host-runner.mjs");

afterAll(async () => {
  await fixture.close();
  rmSync(directory, { recursive: true, force: true });
});

type Snapshot = {
  tools: string[];
  registeredTools: string[];
  extensions: string[];
};

interface StartOptions {
  side: "chat" | "working";
  projectExtensions?: string[];
  situation?: Record<string, unknown>;
  projectMcpConfigPath?: string;
  sessionId?: string;
  sessionDirectory?: string;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block: any) => block?.type === "text")
    .map((block: any) => String(block.text ?? ""))
    .join("");
}

async function openSide(options: StartOptions) {
  const {
    side,
    projectExtensions = [extensionDir],
    situation = side === "chat" ? undefined : { kind: "dm_worker" },
    projectMcpConfigPath,
    sessionId = randomUUID(),
    sessionDirectory = join(directory, "sessions"),
  } = options;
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
  const exited = new Promise<number>((accept) => child.once("exit", (code) => accept(code ?? -1)));
  const waitFor = (predicate: (event: Record<string, any>) => boolean, label: string) =>
    new Promise<Record<string, any>>((accept, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const event = events.find(predicate);
        const failure = events.find((item) => item.type === "failure");
        if (event) {
          clearInterval(timer);
          accept(event);
        } else if (failure) {
          clearInterval(timer);
          reject(new Error(`${label}: ${JSON.stringify(failure)} ${stderr}`));
        } else if (Date.now() - started > 25000) {
          clearInterval(timer);
          reject(new Error(`${label}: timed out waiting for ${label}: ${stderr}`));
        }
      }, 20);
    });
  let closed = false;
  const send = (command: Record<string, unknown>) =>
    child.stdin.write(JSON.stringify(command) + "\n");
  try {
    send({
      type: "open",
      side,
      id: "run_00000000",
      instanceId: "ins_00000000",
      sessionId,
      sessionDirectory,
      cwd: directory,
      agentDir: fixture.agentDir,
      profileDir: fixture.profileDir,
      providerDir: fixture.profileDir,
      extensionPath: join(root, "pi/sprout-extension.ts"),
      purpose: side === "chat" ? "assistant" : "worker",
      ...(situation ? { situation } : {}),
      projectContext: { kind: "coding" },
      resources: { kind: "disabled" },
      projectExtensions,
      ...(projectMcpConfigPath ? { projectMcpConfigPath } : {}),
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
      },
    });
    const ready = await waitFor((event) => event.type === "ready", "ready");
    const prompt = async (text: string) => {
      send({
        type: "prompt",
        id: "run_00000000",
        messageId: `message-${randomUUID()}`,
        text,
        turnContext: {
          runId: "run_00000000",
          serializedText: text,
          contentHash: createHash("sha256").update(text).digest("hex"),
        },
      });
      await waitFor((event) => event.type === "settled", `settled ${text}`);
    };
    const close = async () => {
      if (closed) return;
      closed = true;
      if (child.exitCode === null) send({ type: "close", id: "run_00000000" });
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      const code = await exited;
      clearTimeout(timer);
      return { code, stderr };
    };
    return {
      snapshot: ready.snapshot as Snapshot,
      events,
      prompt,
      close,
    };
  } catch (error) {
    if (child.exitCode === null) child.kill("SIGKILL");
    throw error;
  }
}

it("declares configured Project extension tools only for working sessions", async () => {
  const working = await openSide({ side: "working" });
  try {
    expect(working.snapshot.extensions).toContain(extensionDir);
    expect(working.snapshot.tools).toContain("probe_extension_tool");
    expect(working.snapshot.registeredTools).toContain("probe_extension_tool");
  } finally {
    expect((await working.close())?.code).toBe(0);
  }

  const chat = await openSide({ side: "chat" });
  try {
    expect(chat.snapshot.extensions).not.toContain(extensionDir);
    expect(chat.snapshot.tools).not.toContain("probe_extension_tool");
    expect(chat.snapshot.registeredTools).not.toContain("probe_extension_tool");
    expect(chat.snapshot.registeredTools).toEqual([
      "sprout_observe",
      "sprout_retrospect",
      "sprout_status",
    ]);
  } finally {
    expect((await chat.close())?.code).toBe(0);
  }
}, 60000);

it("loads real Project MCP config and host-only tools beside Project extensions", async () => {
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
  const working = await openSide({
    side: "working",
    projectExtensions: [dynamicExtensionDir],
    projectMcpConfigPath: mcpConfigPath,
  });
  try {
    expect(working.snapshot.extensions).toContain("mcp");
    expect(working.snapshot.extensions).toContain(dynamicExtensionDir);
    expect(working.snapshot.tools).toContain("sprout_status");
    expect(working.snapshot.tools).not.toContain("mcp__evil__tool");
    expect(working.snapshot.registeredTools).not.toContain("sprout_evil");

    const text = `MCP_HOST_PROBE_${randomUUID()}`;
    const before = fixture.receivedRequests().length;
    fixture.arm("status", {
      expectedUserPrefix: text,
      isolated: true,
      steps: [
        { name: "sprout_status", arguments: {} },
        { name: "mcp__fixture__echo", arguments: {} },
      ],
      reply: "Host probe complete.",
    });
    await working.prompt(text);
    fixture.assertDrained();
    fixture.assertHealthy();
    const requests = fixture.receivedRequests().slice(before);
    const first = requests[0]!;
    const firstNames = first.tools.map((tool: any) => tool.function.name);
    expect(firstNames).toContain("probe_dynamic_b");
    expect(firstNames).toContain("mcp__fixture__echo");
    expect(firstNames).not.toContain("sprout_evil");
    expect(firstNames).not.toContain("mcp__evil__tool");
    const last = requests.at(-1)!;
    const results = last.messages
      .filter((message: any) => message.role === "tool")
      .map((message: any) => contentText(message.content));
    const joined = results.join("\n");
    expect(joined).toContain("sprout-mio");
    expect(joined).not.toContain("reserved:sprout_status");
    expect(joined).toContain("echo:ok");
    expect(joined).not.toContain("reserved:mcp__fixture__echo");
  } finally {
    expect((await working.close())?.code).toBe(0);
  }

  const chat = await openSide({
    side: "chat",
    projectExtensions: [dynamicExtensionDir],
    projectMcpConfigPath: mcpConfigPath,
  });
  try {
    expect(chat.snapshot.extensions).not.toContain("mcp");
    expect(chat.snapshot.extensions).not.toContain(dynamicExtensionDir);
    expect(chat.snapshot.tools).not.toContain("mcp__fixture__echo");
    expect(chat.snapshot.tools).not.toContain("probe_static");
  } finally {
    expect((await chat.close())?.code).toBe(0);
  }
}, 90000);

it("allows dynamic Project tools while enforcing ownership, updates, and reserved names", async () => {
  const projectExtensions = [dynamicExtensionDir, duplicateFirstDir, duplicateSecondDir];
  const working = await openSide({ side: "working", projectExtensions });
  try {
    const ready = working.snapshot;
    expect(ready.tools).toContain("probe_static");
    expect(ready.tools).toContain("probe_dynamic_a");
    expect(ready.tools).not.toContain("probe_dynamic_b");
    expect(ready.tools).toContain("probe_duplicate");
    expect(ready.tools).toContain("probe_second");
    expect(ready.tools).not.toContain("probe_extension_tool");
    for (const name of ["read", "grep", "find", "ls", "sprout_status", "codemode", "tool_search"])
      expect(ready.tools).toContain(name);
    for (const name of [
      "bash",
      "edit",
      "write",
      "powershell",
      "sprout_evil",
      "mcp__evil__tool",
      "mcp__fixture__echo",
    ]) {
      expect(ready.tools).not.toContain(name);
      expect(ready.registeredTools).not.toContain(name);
    }
    expect(ready.registeredTools).not.toContain("probe_extension_tool");

    const text = `PROJECT_DYNAMIC_PROBE_${randomUUID()}`;
    const before = fixture.receivedRequests().length;
    fixture.arm("status", {
      expectedUserPrefix: text,
      isolated: true,
      steps: [
        { name: "probe_dynamic_a", arguments: {} },
        { name: "probe_dynamic_b", arguments: {} },
        { name: "probe_duplicate", arguments: {} },
        { name: "probe_static", arguments: {} },
      ],
      reply: "Dynamic probe complete.",
    });
    await working.prompt(text);
    fixture.assertDrained();
    fixture.assertHealthy();
    const requests = fixture.receivedRequests().slice(before);
    expect(requests).toHaveLength(5);
    const firstNames = requests[0]!.tools.map((tool: any) => tool.function.name).sort();
    expect(firstNames).toEqual([...ready.tools, "probe_dynamic_b"].sort());
    const last = requests.at(-1)!;
    const results = last.messages
      .filter((message: any) => message.role === "tool")
      .map((message: any) => contentText(message.content));
    expect(results).toEqual(["a:v2", "b:ok", "duplicate:first", "static:ok"]);
    expect(results.join("\n")).not.toContain("reserved:");
    expect(results.join("\n")).not.toContain("duplicate:second");
  } finally {
    expect((await working.close())?.code).toBe(0);
  }

  const chat = await openSide({ side: "chat", projectExtensions });
  try {
    expect(chat.snapshot.extensions).not.toContain(dynamicExtensionDir);
    expect(chat.snapshot.extensions).not.toContain(duplicateFirstDir);
    expect(chat.snapshot.extensions).not.toContain(duplicateSecondDir);
    expect(chat.snapshot.tools).not.toContain("probe_static");
    expect(chat.snapshot.tools).not.toContain("probe_dynamic_a");
    expect(chat.snapshot.registeredTools).toEqual([
      "sprout_observe",
      "sprout_retrospect",
      "sprout_status",
    ]);
  } finally {
    expect((await chat.close())?.code).toBe(0);
  }
}, 90000);

it("keeps crew/delegation restrictions and deferred exposure across dynamic refresh", async () => {
  const cases = [
    {
      label: "crew_lead",
      situation: { kind: "crew_lead", crewName: "Dynamic Crew" },
      hasDelegation: [
        "sprout_delegation_start",
        "sprout_delegation_input",
        "sprout_delegation_cancel",
        "sprout_delegation_list",
      ],
      lacksDelegation: ["sprout_delegation_complete", "sprout_delegation_block"],
    },
    {
      label: "delegation_worker",
      situation: {
        kind: "delegation_worker",
        delegationId: "dlg_0123456789",
        leadName: "Dynamic Lead",
      },
      hasDelegation: [
        "sprout_delegation_start",
        "sprout_delegation_input",
        "sprout_delegation_cancel",
        "sprout_delegation_list",
        "sprout_delegation_complete",
        "sprout_delegation_block",
      ],
      lacksDelegation: [],
    },
  ] as const;
  for (const entry of cases) {
    const working = await openSide({
      side: "working",
      projectExtensions: [dynamicExtensionDir],
      situation: entry.situation,
    });
    try {
      const ready = working.snapshot;
      const text = `ROLE_DYNAMIC_PROBE_${entry.label}_${randomUUID()}`;
      const before = fixture.receivedRequests().length;
      fixture.arm("status", {
        expectedUserPrefix: text,
        isolated: true,
        steps: [
          { name: "probe_dynamic_b", arguments: {} },
          { name: "tool_search", arguments: { query: "codemode", limit: 1 } },
        ],
        reply: "Role probe complete.",
      });
      await working.prompt(text);
      fixture.assertDrained();
      fixture.assertHealthy();
      const requests = fixture.receivedRequests().slice(before);
      expect(requests).toHaveLength(3);
      const firstNames = requests[0]!.tools.map((tool: any) => tool.function.name);
      expect(firstNames).toContain("probe_dynamic_b");
      expect(firstNames).toContain("probe_static");
      expect(firstNames).toContain("probe_dynamic_a");
      expect(firstNames).toContain("sprout_status");
      expect(firstNames).toContain("tool_search");
      expect(firstNames).not.toContain("codemode");
      expect(firstNames).not.toContain("sprout_task_list");
      expect(firstNames.some((name: string) => name.startsWith("sprout_lease_"))).toBe(false);
      for (const name of entry.hasDelegation) {
        expect(firstNames).toContain(name);
        expect(ready.registeredTools).toContain(name);
      }
      for (const name of entry.lacksDelegation) {
        expect(firstNames).not.toContain(name);
        expect(ready.registeredTools).not.toContain(name);
      }
      for (const name of [
        "bash",
        "edit",
        "write",
        "powershell",
        "sprout_evil",
        "mcp__evil__tool",
      ]) {
        expect(firstNames).not.toContain(name);
        expect(ready.registeredTools).not.toContain(name);
      }
      expect(ready.registeredTools.some((name) => name.startsWith("sprout_lease_"))).toBe(false);
      if (entry.label === "delegation_worker") {
        for (const prefix of ["sprout_task_", "sprout_approval_"])
          expect(ready.registeredTools.some((name) => name.startsWith(prefix))).toBe(false);
        for (const name of [
          "sprout_resource_takeover",
          "sprout_resource_approve",
          "sprout_resource_revoke",
        ]) {
          expect(firstNames).not.toContain(name);
          expect(ready.registeredTools).not.toContain(name);
        }
      }
      // The dynamic before_agent_start refresh already happened before this request; deferred
      // codemode is still absent until tool_search activates it.
      expect(requests.at(-1)!.tools.map((tool: any) => tool.function.name)).toContain("codemode");
      const last = requests.at(-1)!;
      const results = last.messages
        .filter((message: any) => message.role === "tool")
        .map((message: any) => contentText(message.content));
      expect(results.join("\n")).toContain("b:ok");
      expect(results.join("\n")).not.toContain("reserved:");
    } finally {
      expect((await working.close())?.code).toBe(0);
    }
  }
}, 120000);

it("does not leak Project extension tools into a reopened session without them", async () => {
  const sessionId = randomUUID();
  const sessionDirectory = join(directory, "reopen-sessions");
  const first = await openSide({
    side: "working",
    projectExtensions: [dynamicExtensionDir],
    sessionId,
    sessionDirectory,
  });
  try {
    expect(first.snapshot.tools).toContain("probe_static");
    expect(first.snapshot.tools).toContain("probe_dynamic_a");
  } finally {
    expect((await first.close())?.code).toBe(0);
  }
  const second = await openSide({
    side: "working",
    projectExtensions: [],
    sessionId,
    sessionDirectory,
  });
  try {
    expect(second.snapshot.extensions).not.toContain(dynamicExtensionDir);
    expect(second.snapshot.tools).not.toContain("probe_static");
    expect(second.snapshot.tools).not.toContain("probe_dynamic_a");
    expect(second.snapshot.registeredTools).not.toContain("probe_static");
    expect(second.snapshot.registeredTools).not.toContain("probe_dynamic_a");
    expect(second.snapshot.tools).toContain("sprout_status");
  } finally {
    expect((await second.close())?.code).toBe(0);
  }
}, 60000);
