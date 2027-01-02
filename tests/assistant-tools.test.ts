import { describe, expect, it } from "vite-plus/test";
import { registerAssistantTools } from "../src/extension/assistant-tools";
import type { RemoteToolClient } from "../src/extension/remote-client";
import type { SproutExtensionAPI } from "../src/extension/types";

describe("assistant tool binding", () => {
  it("injects projectId into dispatch without exposing it to the model", async () => {
    const requests: unknown[] = [];
    const client = {
      projectId: "prj_00000001",
      request: async (request: unknown) => {
        requests.push(request);
        return {
          outcome: "response",
          result: { ok: true, data: { runId: "run_00000001" } },
        };
      },
    } as unknown as RemoteToolClient;
    const tools = new Map<string, Parameters<SproutExtensionAPI["registerTool"]>[0]>();
    registerAssistantTools(
      {
        registerTool: (tool: Parameters<SproutExtensionAPI["registerTool"]>[0]) =>
          tools.set(tool.name, tool),
      } as unknown as SproutExtensionAPI,
      client,
    );
    expect([...tools.keys()].sort()).toEqual([
      "sprout_dispatch",
      "sprout_load_skill",
      "sprout_observe",
      "sprout_retrospect",
      "sprout_watch",
    ]);
    expect(tools.has("sprout_assistant_brain")).toBe(false);
    const tool = tools.get("sprout_dispatch");
    expect(tool).toBeDefined();
    const properties = (tool!.parameters as { properties?: Record<string, unknown> }).properties;
    expect(properties).toEqual({ body: expect.anything() });
    expect(properties).not.toHaveProperty("projectId");
    const result = await tool!.execute("call-1", { body: "整理发布检查清单" });
    expect(result.isError).toBe(false);
    expect(requests).toEqual([
      {
        version: 2,
        call: {
          type: "dispatch",
          input: { projectId: "prj_00000001", body: "整理发布检查清单" },
        },
      },
    ]);

    const loadSkill = tools.get("sprout_load_skill");
    expect(loadSkill).toBeDefined();
    const loadProperties = (loadSkill!.parameters as { properties?: Record<string, unknown> })
      .properties;
    expect(Object.keys(loadProperties ?? {})).toEqual(["name"]);
    const loadResult = await loadSkill!.execute("call-2", { name: "ship" });
    expect(loadResult.isError).toBe(false);
    expect(requests[1]).toEqual({
      version: 2,
      call: { type: "load_skill", input: { name: "ship" } },
    });
  });

  it("rejects empty dispatch bodies before sending a request", async () => {
    const requests: unknown[] = [];
    const client = {
      projectId: "prj_binding",
      request: async (request: unknown) => {
        requests.push(request);
        return { outcome: "unknown", reason: "invalid_response" };
      },
    } as unknown as RemoteToolClient;
    const tools = new Map<string, Parameters<SproutExtensionAPI["registerTool"]>[0]>();
    registerAssistantTools(
      {
        registerTool: (tool: Parameters<SproutExtensionAPI["registerTool"]>[0]) =>
          tools.set(tool.name, tool),
      } as unknown as SproutExtensionAPI,
      client,
    );
    const result = await tools.get("sprout_dispatch")!.execute("call-1", { body: "   " });
    expect(result.isError).toBe(true);
    expect(requests).toEqual([]);
  });
});
