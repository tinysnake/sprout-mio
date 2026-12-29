import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  BROWSER_TOOL_NAMES,
  browserToolDescriptions,
  browserToolInputSchemas,
  type BrowserToolName,
} from "../src/contracts/browser-tools";
import {
  browserAutomationSnapshotMetadataSchema,
  browserAutomationSnapshotSchema,
  browserAutomationStatusSchema,
} from "../src/contracts/browser-automation";
import { registerBrowserTools } from "../src/extension/browser-tools";
import type { RemoteToolClient, RemoteToolResponse } from "../src/extension/remote-client";
import { objectToolParameters } from "../src/extension/tool-parameters";
import type { SproutExtensionAPI } from "../src/extension/types";
const expectedTools: BrowserToolName[] = [
  "browser_status",
  "browser_open",
  "browser_dialog",
  "browser_navigate",
  "browser_resize",
  "browser_set_appearance",
  "browser_snapshot",
  "browser_act",
  "browser_evaluate",
  "browser_wait_for",
  "browser_recording_start",
  "browser_recording_stop",
  "browser_list",
  "browser_close",
];

describe("browser tool contracts", () => {
  it("maps every T3 preview tool to browser_* with exact descriptions and input schemas", () => {
    expect([...BROWSER_TOOL_NAMES].sort()).toEqual([...expectedTools].sort());
    for (const name of expectedTools) {
      expect(browserToolDescriptions[name]).toBeTruthy();
      expect(browserToolDescriptions[name]).not.toMatch(/preview/i);
      expect(browserToolDescriptions[name]).not.toContain("preview_");
      const parameters = objectToolParameters(browserToolInputSchemas[name], {
        unrepresentable: "any",
      });
      expect(parameters.type).toBe("object");
      expect(parameters.additionalProperties).toBe(false);
    }
    expect(browserToolDescriptions.browser_act).toContain("browser_snapshot");
    expect(browserToolDescriptions.browser_snapshot).toContain("browser_evaluate");
    expect(browserToolDescriptions.browser_status).toContain("browser_open");
    expect(browserToolDescriptions.browser_list).toContain("browser_*");
    const open = objectToolParameters(browserToolInputSchemas.browser_open) as {
      properties: Record<string, { description?: string }>;
    };
    expect(open.properties.url?.description).toBe(
      "First page URL. Absolute http(s) URL, or a bare host (https; http for loopback). Omit to open a blank tab.",
    );
    expect(open.properties.profileId?.description).toBe(
      "Profile id or name from browser_status, for a new tab. Default: the user's. A tab keeps its profile.",
    );
    expect(open.properties.reuseExistingTab?.description).toBe(
      "Reuse `tabId`, or your current tab. Default true. False makes a new tab.",
    );
    expect(browserToolInputSchemas.browser_status.safeParse({ tabId: "not-a-tab" }).success).toBe(
      false,
    );
    expect(browserToolInputSchemas.browser_close.safeParse({ tabId: "btb_01234567" }).success).toBe(
      true,
    );
    expect(
      browserToolInputSchemas.browser_open.safeParse({
        tabId: "btb_01234567",
        reuseExistingTab: false,
      }).success,
    ).toBe(false);
  });

  it("registers browser tools and returns snapshot screenshots as Pi image blocks", async () => {
    const tools = new Map<string, Parameters<SproutExtensionAPI["registerTool"]>[0]>();
    const requests: unknown[] = [];
    const snapshot = browserAutomationSnapshotSchema.parse({
      environmentId: "env_01234567",
      chatId: "cnv_01234567",
      tabId: "btb_01234567",
      agentSessionId: "run-instance",
      generation: 0,
      serverEpoch: "boot-test",
      url: "http://127.0.0.1/",
      title: "Local",
      loading: false,
      visibleText: "Example page",
      accessibilityTree: [],
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
      screenshot: { mimeType: "image/png", data: "iVBORw0KGgo=", width: 320, height: 200 },
    });
    const client: RemoteToolClient = {
      projectId: "prj_01234567",
      async request(request): Promise<RemoteToolResponse> {
        requests.push(request);
        const call = request.call;
        if (call.type !== "browser") throw new Error("expected browser call");
        if (call.input.tool === "browser_snapshot")
          return {
            outcome: "response",
            result: { ok: true, data: snapshot, requestId: "req_01234567" },
          };
        if (call.input.tool === "browser_status")
          return {
            outcome: "response",
            result: {
              ok: true,
              data: browserAutomationStatusSchema.parse({
                environmentId: "env_01234567",
                chatId: "cnv_01234567",
                agentSessionId: "run-instance",
                serverEpoch: "boot-test",
                available: true,
                visible: false,
                tabId: null,
                url: null,
                title: null,
                loading: false,
              }),
              requestId: "req_01234567",
            },
          };
        throw new Error(`unexpected tool ${call.input.tool}`);
      },
    };
    registerBrowserTools(
      {
        registerTool(tool) {
          tools.set(tool.name, tool);
        },
      },
      client,
    );
    expect([...tools.keys()].sort()).toEqual([...expectedTools].sort());
    for (const [name, tool] of tools) {
      expect(tool.description).toBe(browserToolDescriptions[name as BrowserToolName]);
    }
    const snapshotTool = tools.get("browser_snapshot")!;
    const result = await snapshotTool.execute("snap", { includeImage: true });
    expect(result.isError).toBe(false);
    const image = result.content.find((block) => block.type === "image");
    expect(image).toEqual({ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" });
    expect(result.details.outcome).toBe("succeeded");
    expect(
      (result.details.data as { screenshot: Record<string, unknown> }).screenshot.data,
    ).toBeUndefined();
    const text = result.content.find((block) => block.type === "text");
    expect(text && "text" in text ? text.text : "").not.toContain("iVBORw0KGgo=");
    const lastRequest = requests.at(-1) as {
      call: { type: string; input: { projectId: string; tool: string; input: unknown } };
    };
    expect(lastRequest.call.type).toBe("browser");
    expect(lastRequest.call.input.projectId).toBe("prj_01234567");

    const actTool = tools.get("browser_act")!;
    const before = requests.length;
    const leaked = await actTool.execute("bad", {
      action: "click",
      locator: "button",
      modifiers: ["Shift"],
    });
    expect(leaked.isError).toBe(true);
    expect(leaked.details).toMatchObject({
      outcome: "failed",
      error: {
        code: "validation_failed",
        message: "click does not take modifiers; only press does.",
      },
    });
    expect(requests.length).toBe(before);

    const statusTool = tools.get("browser_status")!;
    const forged = await statusTool.execute("forged", { projectId: "prj_99999999" });
    expect(forged.isError).toBe(true);
    expect((forged.details.error as { code: string }).code).toBe("validation_failed");
    expect(requests.length).toBe(before);
  });

  it("keeps metadata snapshots free of an image block", async () => {
    const tools = new Map<string, Parameters<SproutExtensionAPI["registerTool"]>[0]>();
    const metadata = browserAutomationSnapshotMetadataSchema.parse({
      environmentId: "env_01234567",
      chatId: "cnv_01234567",
      tabId: "btb_01234567",
      agentSessionId: null,
      generation: 0,
      serverEpoch: "boot-test",
      url: "http://127.0.0.1/",
      title: "Local",
      loading: false,
      visibleText: "",
      accessibilityTree: [],
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
      screenshot: { width: 320, height: 200 },
    });
    const client: RemoteToolClient = {
      projectId: "prj_01234567",
      async request(): Promise<RemoteToolResponse> {
        return {
          outcome: "response",
          result: { ok: true, data: metadata, requestId: "req_01234567" },
        };
      },
    };
    registerBrowserTools(
      {
        registerTool(tool) {
          tools.set(tool.name, tool);
        },
      },
      client,
    );
    const result = await tools.get("browser_snapshot")!.execute("snap", {});
    expect(result.isError).toBe(false);
    expect(result.content.some((block) => block.type === "image")).toBe(false);
    const last = browserToolInputSchemas.browser_snapshot;
    expect(last.safeParse({ includeImage: true }).success).toBe(true);
  });

  it("saves full-resolution snapshots to screenshotPath without an image block", async () => {
    const directory = join(tmpdir(), `sprout-browser-artifacts-test-${process.pid}`);
    process.env.SPROUT_BROWSER_ARTIFACTS_DIR = directory;
    const tools = new Map<string, Parameters<SproutExtensionAPI["registerTool"]>[0]>();
    const snapshot = browserAutomationSnapshotSchema.parse({
      environmentId: "env_01234567",
      chatId: "cnv_01234567",
      tabId: "btb_01234567",
      agentSessionId: "run-instance",
      generation: 0,
      serverEpoch: "boot-test",
      url: "http://127.0.0.1:5173/",
      title: "Local",
      loading: false,
      visibleText: "",
      accessibilityTree: [],
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
      screenshot: { mimeType: "image/png", data: "iVBORw0KGgo=", width: 320, height: 200 },
      fullScreenshot: { data: "iVBORw0KGgo=", width: 640, height: 400 },
    });
    const client: RemoteToolClient = {
      projectId: "prj_01234567",
      async request(): Promise<RemoteToolResponse> {
        return {
          outcome: "response",
          result: { ok: true, data: snapshot, requestId: "req_01234567" },
        };
      },
    };
    registerBrowserTools(
      {
        registerTool(tool) {
          tools.set(tool.name, tool);
        },
      },
      client,
    );
    const result = await tools.get("browser_snapshot")!.execute("save", { save: true });
    expect(result.isError).toBe(false);
    expect(result.content.some((block) => block.type === "image")).toBe(false);
    const details = result.details.data as { url: string; screenshotPath: string };
    expect(details.url).toBe("http://127.0.0.1:5173/");
    expect(details.screenshotPath.startsWith(directory)).toBe(true);
    expect(existsSync(details.screenshotPath)).toBe(true);
  });
});
