import { describe, expect, it } from "vite-plus/test";
import { registerAssistantTools } from "../src/extension/assistant-tools";
import type { RemoteToolClient } from "../src/extension/remote-client";
import type { SproutExtensionAPI } from "../src/extension/types";

describe("assistant tool binding", () => {
  it("injects projectId into brain control without exposing it to the model", async () => {
    const requests: unknown[] = [];
    const client = {
      projectId: "prj_binding",
      request: async (request: unknown) => {
        requests.push(request);
        return {
          outcome: "response",
          result: { ok: true, data: { action: "status", projectId: "prj_binding" } },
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
    const tool = tools.get("sprout_assistant_brain");
    expect(tool).toBeDefined();
    const properties = (tool!.parameters as { properties?: Record<string, unknown> }).properties;
    expect(properties).not.toHaveProperty("projectId");
    const result = await tool!.execute("call-1", { action: "status" });
    expect(result.isError).toBe(false);
    expect(requests).toEqual([
      {
        version: 2,
        call: {
          type: "assistant_brain_control",
          input: { projectId: "prj_binding", action: "status" },
        },
      },
    ]);
  });
});
