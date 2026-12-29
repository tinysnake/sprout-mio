import { describe, expect, it } from "vite-plus/test";
import { registerApprovalTools } from "../src/extension/approval-tools";
import { registerAssistantTools } from "../src/extension/assistant-tools";
import { registerBrowserTools } from "../src/extension/browser-tools";
import { registerCrewDelegationTools } from "../src/extension/crew-delegation-tools";
import { registerDelegationTools } from "../src/extension/delegation-tools";
import { registerGitReadTool } from "../src/extension/git-read";
import { registerInfoHubTools } from "../src/extension/info-hub-tools";
import { registerRemoteTools } from "../src/extension/remote-tools";
import { registerSproutStatus } from "../src/extension/status";
import { registerTaskTools } from "../src/extension/task-tools";
import { registerCurrentTimeTool, registerSleepTool } from "../src/extension/time-tools";
import type { RemoteToolClient } from "../src/extension/remote-client";
import type { SproutExtensionAPI } from "../src/extension/types";

function propertyNames(schema: unknown, found: string[] = []): string[] {
  if (schema === null || typeof schema !== "object") return found;
  if (Array.isArray(schema)) {
    for (const item of schema) propertyNames(item, found);
    return found;
  }
  const node = schema as Record<string, unknown>;
  const properties = node.properties;
  if (properties && typeof properties === "object" && !Array.isArray(properties)) {
    for (const [key, value] of Object.entries(properties)) {
      found.push(key);
      propertyNames(value, found);
    }
  }
  for (const key of [
    "oneOf",
    "anyOf",
    "allOf",
    "items",
    "additionalProperties",
    "$defs",
    "definitions",
  ])
    if (node[key] !== undefined) propertyNames(node[key], found);
  return found;
}

function patterns(schema: unknown, found: string[] = []): string[] {
  if (schema === null || typeof schema !== "object") return found;
  if (Array.isArray(schema)) {
    for (const item of schema) patterns(item, found);
    return found;
  }
  const node = schema as Record<string, unknown>;
  if (typeof node.pattern === "string") found.push(node.pattern);
  for (const value of Object.values(node)) patterns(value, found);
  return found;
}

function registeredTools() {
  const tools = new Map<string, Parameters<SproutExtensionAPI["registerTool"]>[0]>();
  const pi = {
    registerTool: (tool: Parameters<SproutExtensionAPI["registerTool"]>[0]) =>
      tools.set(tool.name, tool),
    registerCommand: () => {},
  } as unknown as SproutExtensionAPI;
  const client = {
    projectId: "prj_00000000",
    request: async () => ({ outcome: "unknown", reason: "transport_error" }),
  } as unknown as RemoteToolClient;
  registerRemoteTools(pi, client);
  registerTaskTools(pi, client);
  registerApprovalTools(pi, client);
  registerAssistantTools(pi, client);
  registerBrowserTools(pi, client);
  registerDelegationTools(pi, client);
  registerCrewDelegationTools(pi, client);
  registerInfoHubTools(pi, client);
  registerSproutStatus(pi);
  registerCurrentTimeTool(pi);
  registerSleepTool(pi);
  registerGitReadTool(pi);
  return tools;
}

describe("agent tool surface never asks the model for projectId", () => {
  // Project and caller identity come from the run grant; a model-visible projectId
  // would let a tool call drift from the grant or be rejected as an unknown field.
  it("every registered tool schema is free of projectId", () => {
    const tools = registeredTools();
    expect(tools.size).toBeGreaterThan(0);
    for (const [name, tool] of tools) {
      const names = propertyNames(tool.parameters);
      expect(
        names.filter((key) => /projectid/i.test(key)),
        name,
      ).toEqual([]);
      expect(tool.description).not.toMatch(/projectid/i);
    }
  });
});

describe("agent tool schemas use portable regex syntax", () => {
  it("does not expose Unicode property escapes to model providers", () => {
    const tools = registeredTools();
    expect(tools.size).toBeGreaterThan(0);
    for (const [name, tool] of tools) {
      for (const pattern of patterns(tool.parameters)) {
        expect(pattern, name).not.toMatch(/\\[pP]\{/);
      }
    }
  });
});
