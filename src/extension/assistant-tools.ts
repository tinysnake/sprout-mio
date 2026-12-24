import { z } from "zod";
import { ASSISTANT_TOOL_SPEC } from "../contracts/assistant";
import { ASSISTANT_BRAIN_CONTROL_TOOL_SPEC } from "../contracts/assistant-brain";
import { remoteAgentRequestSchema } from "../contracts/remote";
import type { RemoteToolClient } from "./remote-client";
import { objectToolParameters } from "./tool-parameters";
import type { SproutExtensionAPI } from "./types";
export function registerAssistantTools(
  pi: Pick<SproutExtensionAPI, "registerTool">,
  client: RemoteToolClient,
  options: { exclude?: ReadonlySet<string>; include?: ReadonlySet<string> } = {},
) {
  const specs = {
    ...ASSISTANT_TOOL_SPEC,
    ...ASSISTANT_BRAIN_CONTROL_TOOL_SPEC,
  };
  for (const [name, spec] of Object.entries(specs)) {
    if (options.exclude?.has(name)) continue;
    if (options.include && !options.include.has(name)) continue;
    const rawSchema = spec.input as z.ZodTypeAny;
    const isAssistantSurface = name === "sprout_observe" || name === "sprout_watch";
    let inputSchema: z.ZodTypeAny;
    if (isAssistantSurface) {
      inputSchema = rawSchema;
    } else {
      const shaped = rawSchema as z.ZodObject<z.ZodRawShape>;
      const { projectId: _projectId, ...shape } = shaped.shape;
      inputSchema = z.strictObject(shape);
    }
    pi.registerTool({
      name,
      label: name,
      description: spec.description,
      parameters: objectToolParameters(inputSchema),
      async execute(_id, parameters, signal) {
        const raw =
          parameters && typeof parameters === "object" && !Array.isArray(parameters)
            ? (parameters as Record<string, unknown>)
            : {};
        const parsed = inputSchema.safeParse(
          isAssistantSurface ? raw : { ...raw, projectId: client.projectId },
        );
        if (!parsed.success)
          return {
            content: [{ type: "text", text: "Invalid assistant input" }],
            details: {},
            isError: true,
          };
        const request = remoteAgentRequestSchema.parse({
          version: 2,
          call: { type: spec.call, input: parsed.data },
        });
        const response = await client.request(request, signal);
        return {
          content: [{ type: "text", text: JSON.stringify(response) }],
          details: response,
          isError: response.outcome !== "response" || !response.result.ok,
        };
      },
    });
  }
}
