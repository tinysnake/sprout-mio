import { z } from "zod";
import {
  ASSISTANT_BRAIN_SUBMIT_TOOL,
  ASSISTANT_BRAIN_SUBMIT_TOOL_SPEC,
  assistantBrainSubmitInputSchema,
} from "../contracts/assistant-brain";
import { remoteAgentRequestSchema } from "../contracts/remote";
import type { RemoteToolClient } from "./remote-client";
import { objectToolParameters } from "./tool-parameters";
import type { SproutExtensionAPI } from "./types";

const inputShape = z.strictObject({
  kind: assistantBrainSubmitInputSchema.shape.kind,
  text: assistantBrainSubmitInputSchema.shape.text,
});

/**
 * 大脑唯一的私有结果出口。它只通过 attempt 专用远程授权提交到后台记录，不写公开 DM。
 */
export function registerBrainTools(
  pi: Pick<SproutExtensionAPI, "registerTool">,
  client: RemoteToolClient,
  getContextSteerMessageIds?: (toolCallId: string) => string[] | undefined,
) {
  pi.registerTool({
    name: ASSISTANT_BRAIN_SUBMIT_TOOL,
    label: ASSISTANT_BRAIN_SUBMIT_TOOL,
    description: ASSISTANT_BRAIN_SUBMIT_TOOL_SPEC.description,
    parameters: objectToolParameters(inputShape),
    async execute(id, parameters, signal) {
      const parsed = inputShape.safeParse(parameters);
      if (!parsed.success)
        return {
          content: [{ type: "text", text: "Invalid structured result" }],
          details: {},
          isError: true,
        };
      const contextSteerMessageIds = getContextSteerMessageIds?.(id);
      if (contextSteerMessageIds === undefined)
        return {
          content: [{ type: "text", text: "Unverified model turn context" }],
          details: {},
          isError: true,
        };
      const request = remoteAgentRequestSchema.parse({
        version: 2,
        call: {
          type: "assistant_brain_submit",
          input: {
            ...parsed.data,
            projectId: client.projectId,
            ...(contextSteerMessageIds ? { contextSteerMessageIds } : {}),
          },
        },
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
