import { approvalToolInputSchemas, type ApprovalToolName } from "../contracts/approval-card";
import { remoteAgentRequestSchema } from "../contracts/remote";
import type { RemoteAgentRequest } from "../contracts/remote";
import { objectToolParameters } from "./tool-parameters";
import type { RemoteToolClient, RemoteToolResponse } from "./remote-client";
import type { SproutExtensionAPI, SproutToolResult } from "./types";

const AWAIT_CHUNK_MS = 20_000;

const descriptions: Record<ApprovalToolName, string> = {
  sprout_approval_create:
    "Create an approval card for the Human in this DM, Crew, ordinary thread, or the Project system-event collaboration (forbidden in delegation child chats). In the system-event collaboration, pass systemEventId from the triggering event so the Inbox decision links back to that event. kind=blocking waits by default for the first answer and returns the blocking outcome; kind=answer_needed posts questions and continues; kind=report is read-only and archives once read. Questions carry stable ids, types, required flags, and isolated HTML stems/options; Sprout owns controls and whole-card submission. Set wait=false to return immediately after creating a blocking card.",
  sprout_approval_await:
    "Wait for an existing blocking card of this Agent to resolve (answer, cancel, timeout, or interruption). Safe to call again after a restart: the outcome is delivered once and repeated calls are deduplicated.",
  sprout_approval_get:
    "Read one approval card authored by this Agent, including latest answer revision.",
  sprout_approval_cancel:
    "Cancel one approval card authored by this Agent, including while editing. Submitted answers are preserved; opening the card shows it is canceled.",
};

function failureResult(message: string): SproutToolResult {
  const error = {
    ok: false as const,
    requestId: "approval-tool-validation",
    error: {
      code: "validation_failed" as const,
      message,
      requestId: "approval-tool-validation",
    },
  };
  return {
    content: [{ type: "text", text: JSON.stringify(error) }],
    details: error,
    isError: true,
  };
}

function result(response: RemoteToolResponse): SproutToolResult {
  const details = response.outcome === "response" ? response.result : response;
  return {
    content: [{ type: "text", text: JSON.stringify(details) }],
    details,
    isError: response.outcome !== "response" || !response.result.ok,
  };
}

function parseTool(
  name: ApprovalToolName,
  raw: unknown,
  projectId: string,
): { request: RemoteAgentRequest; wait: boolean; cardId?: string } {
  if (name === "sprout_approval_create") {
    const input = approvalToolInputSchemas.sprout_approval_create.parse(raw);
    const { wait, ...rest } = input;
    const shouldWait = rest.kind === "blocking" && wait !== false;
    return {
      request: remoteAgentRequestSchema.parse({
        version: 2,
        call: {
          type: "approval_mutate",
          input: { ...rest, projectId, action: "create", wait: shouldWait },
        },
      }),
      wait: shouldWait,
    };
  }
  if (name === "sprout_approval_await") {
    const input = approvalToolInputSchemas.sprout_approval_await.parse(raw);
    return {
      request: remoteAgentRequestSchema.parse({
        version: 2,
        call: {
          type: "approval_mutate",
          input: { ...input, projectId, action: "await", waitMs: AWAIT_CHUNK_MS },
        },
      }),
      wait: false,
      cardId: input.cardId,
    };
  }
  if (name === "sprout_approval_get") {
    const input = approvalToolInputSchemas.sprout_approval_get.parse(raw);
    return {
      request: remoteAgentRequestSchema.parse({
        version: 2,
        call: { type: "approval_mutate", input: { ...input, projectId, action: "get" } },
      }),
      wait: false,
    };
  }
  const input = approvalToolInputSchemas.sprout_approval_cancel.parse(raw);
  return {
    request: remoteAgentRequestSchema.parse({
      version: 2,
      call: { type: "approval_mutate", input: { ...input, projectId, action: "cancel" } },
    }),
    wait: false,
  };
}

function awaitRequest(projectId: string, cardId: string): RemoteAgentRequest {
  return remoteAgentRequestSchema.parse({
    version: 2,
    call: {
      type: "approval_mutate",
      input: { projectId, cardId, action: "await", waitMs: AWAIT_CHUNK_MS },
    },
  });
}

async function awaitResolved(
  client: RemoteToolClient,
  projectId: string,
  cardId: string,
  signal: AbortSignal | undefined,
  firstResponse?: RemoteToolResponse,
): Promise<RemoteToolResponse> {
  let response: RemoteToolResponse | undefined = firstResponse;
  for (;;) {
    if (signal?.aborted) return { outcome: "unknown", reason: "cancelled" };
    response ??= await client.request(awaitRequest(projectId, cardId), signal);
    if (response.outcome !== "response" || !response.result.ok) return response;
    const data = response.result.data;
    if ("waiting" in data && data.waiting === false) return response;
    if (!("waiting" in data)) return response;
    response = undefined;
  }
}

export function registerApprovalTools(
  pi: Pick<SproutExtensionAPI, "registerTool">,
  client: RemoteToolClient,
): void {
  for (const name of Object.keys(approvalToolInputSchemas) as ApprovalToolName[]) {
    pi.registerTool({
      name,
      label: name,
      description: descriptions[name],
      parameters: objectToolParameters(approvalToolInputSchemas[name]),
      async execute(_toolCallId, parameters, signal) {
        let parsed: ReturnType<typeof parseTool>;
        try {
          parsed = parseTool(name, parameters, client.projectId);
        } catch {
          return failureResult(
            "Invalid approval card parameters; project and author identity come from the grant.",
          );
        }
        try {
          const response = await client.request(parsed.request, signal);
          if (!parsed.wait) {
            if (
              name === "sprout_approval_await" &&
              response.outcome === "response" &&
              response.result.ok
            ) {
              return result(
                await awaitResolved(client, client.projectId, parsed.cardId!, signal, response),
              );
            }
            return result(response);
          }
          if (response.outcome !== "response" || !response.result.ok) return result(response);
          const data = response.result.data;
          const cardId =
            "cardId" in data && typeof data.cardId === "string" ? data.cardId : undefined;
          if (!cardId) return result(response);
          return result(await awaitResolved(client, client.projectId, cardId, signal));
        } catch {
          return result({ outcome: "unknown", reason: "transport_error" });
        }
      },
    });
  }
}
