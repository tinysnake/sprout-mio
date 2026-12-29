import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { BrowserToolName } from "../src/contracts/browser-tools";
import type { BrowserAutomationRequest } from "../src/contracts/browser-automation";
import type { BrowserBroker, BrowserHostClient } from "../src/server/browser/broker";

const directory = mkdtempSync(join(tmpdir(), "browser-tools-"));
process.env.DATABASE_URL = join(directory, "browser-tools.sqlite");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");

interface FakeTab {
  tabId: string;
  environmentId: string;
  chatId: string;
  agentSessionId: string;
  generation: number;
  serverEpoch: string;
  url: string;
  title: string;
  profileId: string;
}

class TestBrowserHost implements BrowserHostClient {
  readonly requests: BrowserAutomationRequest[] = [];
  readonly tabs = new Map<string, FakeTab>();
  private next = 0;

  private status(request: BrowserAutomationRequest, tab: FakeTab | undefined) {
    return browserAutomationStatusSchema.parse({
      environmentId: request.environmentId,
      chatId: request.chatId,
      agentSessionId: request.agentSessionId,
      serverEpoch: request.serverEpoch,
      available: true,
      visible: false,
      tabId: tab?.tabId ?? null,
      url: tab?.url ?? null,
      title: tab?.title ?? null,
      loading: false,
      ...(tab
        ? {
            control: {
              owner: "agent",
              ownedByCaller: tab.agentSessionId === request.agentSessionId,
              generation: tab.generation,
            },
          }
        : {}),
      tabs: [...this.tabs.values()]
        .filter(
          (item) => item.chatId === request.chatId && item.environmentId === request.environmentId,
        )
        .map((item) => ({
          tabId: item.tabId,
          url: item.url,
          owner: "agent" as const,
          ownedByCaller: item.agentSessionId === request.agentSessionId,
          visible: false,
          profileId: item.profileId,
          agentSessionId: item.agentSessionId,
          generation: item.generation,
          serverEpoch: item.serverEpoch,
        })),
    });
  }

  async request(request: BrowserAutomationRequest): Promise<unknown> {
    this.requests.push(request);
    const input =
      typeof request.input === "object" && request.input !== null
        ? (request.input as Record<string, unknown>)
        : {};
    if (request.operation === "open") {
      let tab = request.tabId === undefined ? undefined : this.tabs.get(request.tabId);
      if (!tab) {
        this.next += 1;
        const tabId = `btb_${this.next.toString(16).padStart(8, "0")}`;
        tab = {
          tabId,
          environmentId: request.environmentId,
          chatId: request.chatId,
          agentSessionId: request.agentSessionId,
          generation: 0,
          serverEpoch: request.serverEpoch,
          url: typeof input.url === "string" ? input.url : "",
          title: "Local",
          profileId: "default",
        };
        this.tabs.set(tabId, tab);
      } else if (typeof input.url === "string") {
        tab.url = input.url;
      }
      return this.status(request, tab);
    }
    if (request.operation === "status")
      return this.status(
        request,
        request.tabId === undefined ? undefined : this.tabs.get(request.tabId),
      );
    const tab =
      request.tabId !== undefined
        ? this.tabs.get(request.tabId)
        : [...this.tabs.values()].find(
            (item) =>
              item.agentSessionId === request.agentSessionId && item.chatId === request.chatId,
          );
    if (!tab) throw new Error(`missing fake tab for ${request.operation}`);
    if (request.operation === "snapshot") {
      if (input.pixelsRequired === false)
        return browserAutomationSnapshotMetadataSchema.parse({
          environmentId: request.environmentId,
          chatId: request.chatId,
          tabId: tab.tabId,
          agentSessionId: request.agentSessionId,
          generation: request.generation,
          serverEpoch: request.serverEpoch,
          url: tab.url,
          title: tab.title,
          loading: false,
          visibleText: "Example page",
          accessibilityTree: [],
          consoleEntries: [],
          networkEntries: [],
          actionTimeline: [],
          screenshot: { width: 320, height: 200 },
        });
      return browserAutomationSnapshotSchema.parse({
        environmentId: request.environmentId,
        chatId: request.chatId,
        tabId: tab.tabId,
        agentSessionId: request.agentSessionId,
        generation: request.generation,
        serverEpoch: request.serverEpoch,
        url: tab.url,
        title: tab.title,
        loading: false,
        visibleText: "Example page",
        accessibilityTree: [],
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
        screenshot: { mimeType: "image/png", data: "iVBORw0KGgo=", width: 320, height: 200 },
      });
    }
    if (request.operation === "click") return undefined;
    if (request.operation === "close") {
      this.tabs.delete(tab.tabId);
      return {};
    }
    throw new Error(`unexpected fake operation ${request.operation}`);
  }
}

const {
  browserAutomationSnapshotMetadataSchema,
  browserAutomationSnapshotSchema,
  browserAutomationStatusSchema,
} = await import("../src/contracts/browser-automation");
const { remoteAgentRequestSchema, remoteToolGrantSchema } = await import("../src/contracts/remote");
const { localEnvironmentId } = await import("../src/domain/environment");
const { executeBrowserToolCall } = await import("../src/server/browser/agent-tools");
const { browserBroker, closeAllBrowserBrokers } = await import("../src/server/browser/service");
const { startRuntime, shutdownRuntime, machineRuntimeContext } =
  await import("../src/server/runtime");
const { sqlite } = await import("../src/db");
const { createProject } = await import("../src/domain/project");
const { createAgentProfile, addProjectMember } = await import("../src/domain/agent");
const { updateProjectProfile } = await import("../src/domain/project-config");
const chats = await import("../src/domain/chat");
const runs = await import("../src/domain/agent-run");
const { PiSessionProcess } = await import("../src/server/pi-host/process");
const { issueRemoteToolGrant, remoteAgentResponse, revokeRemoteToolGrant } =
  await import("../src/server/remote-agent-gateway");
const { initializeRequestContext } = await import("../src/server/request-context");

const ctx = { userId: "browser-tools-human", requestId: "req_11111111" };
let project: ReturnType<typeof createProject>;
let profile: ReturnType<typeof createAgentProfile>;
let chat: ReturnType<typeof chats.createDirectChat>["chat"];
let run: ReturnType<typeof runs.listAgentRuns>[number];
let piProcess: InstanceType<typeof PiSessionProcess>;
const runnerPath = join(directory, "transport.mjs");
const host = new TestBrowserHost();
let broker: BrowserBroker;
let grant: Awaited<ReturnType<typeof issueRemoteToolGrant>>;
let runtime: Awaited<ReturnType<typeof machineRuntimeContext>> & { requestId: string };

beforeAll(async () => {
  await startRuntime();
  sqlite
    .prepare(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
    )
    .run(ctx.userId, ctx.userId, `${ctx.userId}@example.test`);
  project = createProject({ name: "Browser Tools" }, ctx);
  profile = createAgentProfile({ name: "Worker" }, ctx);
  addProjectMember(project.id, profile.id, ctx);
  chat = chats.createDirectChat(project.id, profile.id, ctx).chat;
  chats.sendMessage(chat.id, { senderKind: "human", senderId: ctx.userId, body: "Start" }, ctx);
  run = runs.listAgentRuns(chat.id, ctx)[0]!;
  writeFileSync(
    runnerPath,
    "import {createInterface} from 'node:readline';createInterface({input:process.stdin}).on('line',line=>{if(JSON.parse(line).type==='close')process.exit(0)});",
  );
  piProcess = new PiSessionProcess(run.id, runnerPath);
  runtime = { ...(await machineRuntimeContext()), requestId: ctx.requestId };
  await closeAllBrowserBrokers();
  broker = browserBroker({ hostForEnvironment: () => host });
  grant = issueRemoteToolGrant(run.id, piProcess, runtime);
  runs.transitionAgentRun(
    run.id,
    "running",
    {
      configSnapshot: {
        purpose: "worker",
        provider: "transport",
        model: "none",
        thinking: "off",
        tools: [],
        extensions: [],
        sessionId: run.sessionId,
        sessionFile: join(directory, `${run.id}.jsonl`),
        cwd: directory,
        sdkVersion: "transport",
        profile: {
          purpose: "worker",
          id: profile.id,
          name: profile.name,
          persona: "",
          harness: "pi",
          updatedAt: profile.updatedAt,
        },
      },
    },
    ctx,
  );
});

afterAll(async () => {
  await closeAllBrowserBrokers();
  revokeRemoteToolGrant(run.id, { ...runtime, now: new Date() });
  await piProcess.close();
  await shutdownRuntime("browser-tools-done");
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});

async function invokeBrowser(tool: BrowserToolName, input: unknown) {
  const body = remoteAgentRequestSchema.parse({
    version: 2,
    call: { type: "browser", input: { projectId: project.id, tool, input } },
  });
  const request = new Request("http://127.0.0.1/api/remote/agent", {
    method: "POST",
    headers: { authorization: `Bearer ${grant.secret}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  initializeRequestContext(request);
  const response = await remoteAgentResponse(request);
  return { status: response.status, body: (await response.json()) as any };
}

describe("browser capability and gateway integration", () => {
  it("issues browser capability by default and injects grant identity into broker requests", async () => {
    expect(grant.capabilities).toContain("browser");
    expect(remoteToolGrantSchema.parse({ ...grant }).capabilities).toEqual(["browser"]);

    await expect(
      executeBrowserToolCall(
        { projectId: "prj_99999999", tool: "browser_status", input: {} },
        {
          userId: ctx.userId,
          requestId: ctx.requestId,
          bootId: runtime.bootId,
          now: new Date(),
          projectId: project.id,
          chatId: chat.id,
          instanceId: run.instanceId,
          runId: run.id,
          grantId: grant.secret,
          capabilities: ["browser"],
        } as never,
        { broker },
      ),
    ).rejects.toMatchObject({ code: "forbidden" });

    const opened = await invokeBrowser("browser_open", {
      url: "http://127.0.0.1:4123/",
      reuseExistingTab: false,
    });
    expect(opened.body.ok).toBe(true);
    expect(opened.body.data.tabId).toMatch(/^btb_/);
    const openRequest = host.requests.at(-1)!;
    expect(openRequest.operation).toBe("open");
    expect(openRequest.environmentId).toBe(localEnvironmentId(project.id));
    expect(openRequest.chatId).toBe(chat.id);
    expect(openRequest.agentSessionId).toBe(run.instanceId);
    expect(openRequest.serverEpoch).toBe(broker.serverEpoch());
    expect(openRequest.input).toMatchObject({
      url: "http://127.0.0.1:4123/",
      reuseExistingTab: false,
    });
    expect(JSON.stringify(openRequest)).not.toContain(project.id);

    const metadata = await invokeBrowser("browser_snapshot", {});
    expect(metadata.body.ok).toBe(true);
    expect(metadata.body.data.visibleText).toBe("Example page");
    expect(metadata.body.data.screenshot).toEqual({ width: 320, height: 200 });
    expect(host.requests.at(-1)!.input).toMatchObject({ pixelsRequired: false });

    const snapshot = await invokeBrowser("browser_snapshot", { includeImage: true });
    expect(snapshot.body.ok).toBe(true);
    expect(snapshot.body.data.visibleText).toBe("Example page");
    expect(snapshot.body.data.screenshot).toMatchObject({
      mimeType: "image/png",
      data: "iVBORw0KGgo=",
    });
    expect(host.requests.at(-1)!.input).toEqual({});

    const clicked = await invokeBrowser("browser_act", {
      action: "click",
      locator: "button",
    });
    expect(clicked.body).toMatchObject({ ok: true, data: {} });
    expect(host.requests.at(-1)!.operation).toBe("click");

    const closed = await invokeBrowser("browser_close", {
      tabId: opened.body.data.tabId,
    });
    expect(closed.body).toMatchObject({ ok: true, data: {} });
    expect(host.tabs.size).toBe(0);
  });

  it("rejects browser calls when the project switch turns capability off", async () => {
    updateProjectProfile(project.id, { browserEnabled: false }, ctx);
    const before = host.requests.length;
    const rejected = await invokeBrowser("browser_status", {});
    expect(rejected.body.ok).toBe(false);
    expect(rejected.body.error.code).toBe("forbidden");
    expect(rejected.body.error.message).toBe(
      "Browser tools are off for this chat because the browser capability is not granted. Do not retry them. Ask the user to enable browser access for the project.",
    );
    expect(host.requests.length).toBe(before);

    updateProjectProfile(project.id, { browserEnabled: true }, ctx);
    const allowed = await invokeBrowser("browser_status", {});
    expect(allowed.body.ok).toBe(true);
  });

  it("isolates tabs between parallel agent sessions through the injected agentSessionId", async () => {
    const base = await machineRuntimeContext();
    const contextA = {
      ...base,
      userId: ctx.userId,
      projectId: project.id,
      chatId: chat.id,
      instanceId: "instance-a",
      runId: run.id,
      grantId: "lgr_test",
      capabilities: ["browser"],
    } as Awaited<ReturnType<typeof machineRuntimeContext>> & {
      userId: string;
      projectId: string;
      chatId: string;
      instanceId: string;
      runId: string;
      grantId: string;
      capabilities: "browser"[];
    };
    const contextB = { ...contextA, instanceId: "instance-b" } as typeof contextA;
    const openedA = (await executeBrowserToolCall(
      {
        projectId: project.id,
        tool: "browser_open",
        input: { url: "http://127.0.0.1/a", reuseExistingTab: false },
      },
      contextA as never,
      { broker },
    )) as { tabId: string };
    const openedB = (await executeBrowserToolCall(
      {
        projectId: project.id,
        tool: "browser_open",
        input: { url: "http://127.0.0.1/b", reuseExistingTab: false },
      },
      contextB as never,
      { broker },
    )) as { tabId: string };
    expect(openedA.tabId).not.toBe(openedB.tabId);
    const openRequests = host.requests.filter((item) => item.operation === "open").slice(-2);
    expect(openRequests[0]!.agentSessionId).toBe("instance-a");
    expect(openRequests[1]!.agentSessionId).toBe("instance-b");
    await expect(
      executeBrowserToolCall(
        { projectId: project.id, tool: "browser_close", input: { tabId: openedA.tabId } },
        contextB as never,
        { broker },
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    await executeBrowserToolCall(
      { projectId: project.id, tool: "browser_close", input: { tabId: openedA.tabId } },
      contextA as never,
      { broker },
    );
    await executeBrowserToolCall(
      { projectId: project.id, tool: "browser_close", input: { tabId: openedB.tabId } },
      contextB as never,
      { broker },
    );
  });
});
