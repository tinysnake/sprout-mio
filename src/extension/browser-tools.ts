import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BROWSER_TOOL_NAMES,
  browserToolDescriptions,
  browserToolInputSchemas,
  type BrowserToolName,
} from "../contracts/browser-tools";
import { remoteAgentRequestSchema } from "../contracts/remote";
import type { RemoteAgentRequest } from "../contracts/remote";
import type { RemoteToolClient, RemoteToolResponse } from "./remote-client";
import { objectToolParameters } from "./tool-parameters";
import type { SproutExtensionAPI, SproutToolResult } from "./types";

function validationFailure(message: string): SproutToolResult {
  const details = {
    outcome: "failed",
    error: { code: "validation_failed", message },
  };
  return { content: [{ type: "text", text: JSON.stringify(details) }], details, isError: true };
}

function errorResult(message: string, code = "validation_failed"): SproutToolResult {
  const details = { outcome: "failed", error: { code, message } };
  return { content: [{ type: "text", text: JSON.stringify(details) }], details, isError: true };
}

function screenshotSiteSlug(rawUrl: unknown): string {
  if (typeof rawUrl !== "string") return "site";
  try {
    const slug = new URL(rawUrl).hostname
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48)
      .replace(/-+$/g, "");
    return slug || "site";
  } catch {
    return "site";
  }
}

async function saveScreenshot(url: unknown, data: string): Promise<string> {
  const directory =
    process.env.SPROUT_BROWSER_ARTIFACTS_DIR ?? join(tmpdir(), "sprout-browser-artifacts");
  const fileName = `browser-screenshot-${screenshotSiteSlug(url)}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}.png`;
  const screenshotPath = join(directory, fileName);
  try {
    await mkdir(directory, { recursive: true });
    await writeFile(screenshotPath, Buffer.from(data, "base64"));
  } catch {
    throw new Error(`Could not save browser screenshot to ${screenshotPath}.`);
  }
  return screenshotPath;
}

async function toolResult(
  tool: BrowserToolName,
  response: RemoteToolResponse,
  input: unknown,
): Promise<SproutToolResult> {
  if (response.outcome === "unknown") {
    const details = {
      ...response,
      message: "远端请求结果未知；操作可能已执行。不要自动重试有副作用的操作。",
    };
    return { content: [{ type: "text", text: JSON.stringify(details) }], details, isError: true };
  }
  if (response.outcome === "rejected") {
    const details = { ...response };
    return { content: [{ type: "text", text: JSON.stringify(details) }], details, isError: true };
  }
  if (!response.result.ok) {
    const details = {
      outcome: "failed",
      error: response.result.error,
      requestId: response.result.requestId,
    };
    return { content: [{ type: "text", text: JSON.stringify(details) }], details, isError: true };
  }
  const data = response.result.data;
  if (tool === "browser_snapshot" && typeof data === "object" && data !== null) {
    const snapshot = data as {
      url?: unknown;
      screenshot?: { mimeType?: unknown; data?: unknown; width?: unknown; height?: unknown };
      fullScreenshot?: { data?: unknown; width?: unknown; height?: unknown };
    };
    const imageData = snapshot.screenshot?.data;
    const mimeType = snapshot.screenshot?.mimeType;
    const fullData = snapshot.fullScreenshot?.data;
    const options =
      typeof input === "object" && input !== null
        ? (input as { includeImage?: unknown; save?: unknown })
        : {};
    const save = options.save === true;
    const includeImage = options.includeImage === true;
    if (save && typeof imageData !== "string" && typeof fullData !== "string") {
      return errorResult("Browser snapshot did not contain requested PNG pixels.", "conflict");
    }
    let screenshotPath: string | undefined;
    if (save) {
      try {
        screenshotPath = await saveScreenshot(
          snapshot.url,
          typeof fullData === "string" && fullData.length > 0 ? fullData : (imageData as string),
        );
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error), "internal");
      }
    }
    if (save && !includeImage) {
      const details = {
        outcome: "succeeded",
        data: { url: snapshot.url, screenshotPath },
        requestId: response.result.requestId,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(details) }],
        details,
        isError: false,
      };
    }
    if (typeof imageData === "string" && imageData.length > 0) {
      const { data: _image, ...screenshot } = snapshot.screenshot ?? {};
      const full = snapshot.fullScreenshot
        ? (({ data: _fullImage, ...rest }) => rest)(snapshot.fullScreenshot)
        : undefined;
      const details = {
        outcome: "succeeded",
        data: {
          ...(data as Record<string, unknown>),
          screenshot,
          ...(full ? { fullScreenshot: full } : {}),
          ...(screenshotPath === undefined ? {} : { screenshotPath }),
        },
        requestId: response.result.requestId,
      };
      const content: SproutToolResult["content"] = [
        { type: "text", text: JSON.stringify(details) },
      ];
      if (includeImage) {
        content.push({
          type: "image",
          data: imageData,
          mimeType: typeof mimeType === "string" ? mimeType : "image/png",
        });
      }
      return { content, details, isError: false };
    }
  }
  const details = {
    outcome: "succeeded",
    data,
    requestId: response.result.requestId,
  };
  return { content: [{ type: "text", text: JSON.stringify(details) }], details, isError: false };
}

export function registerBrowserTools(
  pi: Pick<SproutExtensionAPI, "registerTool">,
  client: RemoteToolClient,
): void {
  for (const name of BROWSER_TOOL_NAMES) {
    const schema = browserToolInputSchemas[name];
    pi.registerTool({
      name,
      label: name,
      description: browserToolDescriptions[name],
      parameters: objectToolParameters(schema, { unrepresentable: "any" }),
      async execute(_toolCallId, parameters, signal) {
        let parsed: unknown;
        try {
          parsed = schema.parse(parameters);
        } catch {
          return validationFailure(
            "Invalid browser tool parameters; project and chat identity come from the grant.",
          );
        }
        if (name === "browser_act") {
          const act = parsed as { action?: unknown; modifiers?: unknown };
          if (act.modifiers !== undefined && act.action !== "press")
            return validationFailure(
              `${String(act.action)} does not take modifiers; only press does.`,
            );
        }
        const request: RemoteAgentRequest = remoteAgentRequestSchema.parse({
          version: 2,
          call: {
            type: "browser",
            input: { projectId: client.projectId, tool: name, input: parsed },
          },
        });
        try {
          return await toolResult(name, await client.request(request, signal), parsed);
        } catch {
          return await toolResult(name, { outcome: "unknown", reason: "transport_error" }, parsed);
        }
      },
    });
  }
}
