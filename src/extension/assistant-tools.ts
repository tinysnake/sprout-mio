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
    // 绑定到当前 Project 的工具不把 projectId 暴露给模型，但校验完整输入时必须补回。
    const bindsProject = !isAssistantSurface;
    const shape = bindsProject ? (rawSchema as z.ZodObject<z.ZodRawShape>).shape : undefined;
    const { projectId: _projectId, ...modelShape } = shape ?? {};
    const parametersSchema = bindsProject ? z.strictObject(modelShape) : rawSchema;
    pi.registerTool({
      name,
      label: name,
      description: spec.description,
      parameters: objectToolParameters(parametersSchema),
      async execute(_id, parameters, signal) {
        const raw =
          parameters && typeof parameters === "object" && !Array.isArray(parameters)
            ? (parameters as Record<string, unknown>)
            : {};
        const candidate = bindsProject
          ? { ...raw, projectId: client.projectId }
          : raw;
        const parsed = rawSchema.safeParse(candidate);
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
