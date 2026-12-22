import { createServer } from "node:http";
import { once } from "node:events";
import { describe, expect, it } from "vite-plus/test";
import { createRemoteClient } from "../src/extension/remote-client";
import type { ApprovalAwaitResponse } from "../src/contracts/approval-card";
import type { RemoteAgentRequest } from "../src/contracts/remote";
import { APPROVAL_CARD_GUIDE } from "../src/extension/approval-guide";
import { registerApprovalTools } from "../src/extension/approval-tools";
import type { RemoteToolClient, RemoteToolResponse } from "../src/extension/remote-client";
import type { SproutExtensionAPI } from "../src/extension/types";

const projectId = "prj_00000000";
const requestId = "req_00000000";
const cardId = "apc_00000000";

function collect(client: RemoteToolClient) {
  const tools = new Map<string, Parameters<SproutExtensionAPI["registerTool"]>[0]>();
  registerApprovalTools({ registerTool: (tool) => tools.set(tool.name, tool) }, client);
  return tools;
}

const answered: ApprovalAwaitResponse = {
  projectId,
  cardId,
  status: "answered",
  waiting: false,
  outcome: {
    resolution: "answered",
    status: "answered",
    answerRevision: 1,
    answers: [{ questionId: "q1", value: "a" }],
    timeoutMessage: null,
    cancelReason: null,
    interruptedReason: null,
    resolvedAt: "2026-12-22T00:00:00.000Z",
    deliveredVia: "tool_result",
    deduplicated: false,
  },
};

describe("approval extension tools and guide", () => {
  it("blocking create waits by default via chunked await and returns the outcome", async () => {
    const requests: RemoteAgentRequest[] = [];
    let awaiting = 0;
    const createResponse: RemoteToolResponse = {
      outcome: "response",
      result: {
        ok: true,
        requestId,
        data: {
          projectId,
          cardId,
          kind: "blocking",
          status: "waiting",
          anchorMessageId: "msg_00000000",
          chatId: "cnv_00000000",
          createdAt: "2026-12-22T00:00:00.000Z",
        },
      },
    };
    const waitingResponse: RemoteToolResponse = {
      outcome: "response",
      result: {
        ok: true,
        requestId,
        data: { projectId, cardId, status: "waiting", waiting: true, outcome: null },
      },
    };
    const answeredResponse: RemoteToolResponse = {
      outcome: "response",
      result: { ok: true, requestId, data: answered },
    };
    const client: RemoteToolClient = {
      projectId,
      request: async (request) => {
        requests.push(request);
        if (request.call.type !== "approval_mutate") throw new Error("unexpected");
        if (request.call.input.action === "create") return createResponse;
        awaiting += 1;
        return awaiting === 1 ? waitingResponse : answeredResponse;
      },
    };
    const tool = collect(client).get("sprout_approval_create")!;
    const result = await tool.execute(
      "call-1",
      {
        kind: "blocking",
        title: "请选择",
        questions: [
          {
            id: "q1",
            type: "single_choice",
            required: true,
            html: "<p>选择一个</p>",
            options: [
              { id: "a", label: "A" },
              { id: "b", label: "B" },
            ],
          },
        ],
      },
      new AbortController().signal,
    );
    expect(result.isError).toBe(false);
    expect((result.details as { data: { outcome: unknown } }).data.outcome).toEqual(
      answered.outcome,
    );
    expect(
      requests.map((r) => (r.call.type === "approval_mutate" ? r.call.input.action : "")),
    ).toEqual(["create", "await", "await"]);
    expect(requests[1]!.call.type === "approval_mutate" && requests[1]!.call.input).toMatchObject({
      projectId,
      cardId,
      action: "await",
      waitMs: 20_000,
    });
  });

  it("answer_needed and report create return immediately; get/cancel pass identity", async () => {
    const requests: RemoteAgentRequest[] = [];
    const client: RemoteToolClient = {
      projectId,
      request: async (request) => {
        requests.push(request);
        if (request.call.type !== "approval_mutate") throw new Error("unexpected");
        if (request.call.input.action === "cancel") {
          return {
            outcome: "response",
            result: {
              ok: true,
              requestId,
              data: {
                projectId,
                cardId,
                status: "canceled",
                canceledAt: "2026-12-22T00:00:00.000Z",
                hiddenFromDashboard: false,
              },
            },
          };
        }
        return {
          outcome: "response",
          result: {
            ok: true,
            requestId,
            data: {
              projectId,
              cardId,
              kind: "answer_needed",
              status: "pending",
              anchorMessageId: "msg_00000000",
              chatId: "cnv_00000000",
              createdAt: "2026-12-22T00:00:00.000Z",
            },
          },
        };
      },
    };
    const tools = collect(client);
    const created = await tools.get("sprout_approval_create")!.execute("call-2", {
      kind: "answer_needed",
      title: "补充",
      questions: [{ id: "q1", type: "short_text", html: "<p>说明</p>", required: false }],
    });
    expect(created.isError).toBe(false);
    expect(requests).toHaveLength(1);
    const canceled = await tools.get("sprout_approval_cancel")!.execute("call-3", {
      cardId,
      reason: "不需要",
    });
    expect(canceled.isError).toBe(false);
    expect(requests[1]!.call).toEqual({
      type: "approval_mutate",
      input: { projectId, cardId, action: "cancel", reason: "不需要" },
    });
    const invalid = await tools.get("sprout_approval_create")!.execute("call-4", {
      kind: "report",
      title: "只读",
      questions: [{ id: "q1", type: "short_text", html: "<p>不允许</p>" }],
    });
    expect(invalid.isError).toBe(true);
  });

  it("guide states delegation ban, isolation, one-card submit and cancellation ownership", () => {
    expect(APPROVAL_CARD_GUIDE).toContain("delegation 子对话");
    expect(APPROVAL_CARD_GUIDE).toContain("sprout_approval_cancel");
    expect(APPROVAL_CARD_GUIDE).toContain("Sprout");
  });
});

describe("approval tools through a real HTTP remote client", () => {
  it("parses and binds approval_mutate responses, rejecting mismatched card ids", async () => {
    let calls = 0;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        calls += 1;
        const parsed = JSON.parse(body);
        res.writeHead(200, { "content-type": "application/json" });
        if (parsed.call.input.action === "create") {
          res.end(
            JSON.stringify({
              ok: true,
              requestId: "req_00000000",
              data: {
                projectId,
                cardId,
                chatId: "cnv_00000000",
                anchorMessageId: "msg_00000000",
                kind: "blocking",
                status: "waiting",
                deadlineAt: null,
                createdAt: "2026-12-22T00:00:00.000Z",
              },
            }),
          );
        } else if (parsed.call.input.action === "get") {
          res.end(
            JSON.stringify({
              ok: true,
              requestId: "req_00000000",
              data: {
                projectId,
                cardId: "apc_11111111",
                view: {
                  id: "apc_11111111",
                  projectId,
                  chatId: "cnv_00000000",
                  anchorMessageId: "msg_00000000",
                  authorProfileId: "agt_00000000",
                  authorProfileName: "Worker",
                  authorInstanceId: "ins_00000000",
                  authorRunId: "run_00000000",
                  kind: "report",
                  status: "unread",
                  title: "x",
                  description: null,
                  questions: [],
                  timeoutMessage: null,
                  deadlineAt: null,
                  latestAnswerRevision: 0,
                  stateRevision: 1,
                  read: false,
                  archiveAt: null,
                  archivedAt: null,
                  resolvedAt: null,
                  canceledAt: null,
                  canceledByKind: null,
                  canceledById: null,
                  cancelReason: null,
                  interruptedReason: null,
                  interruptedByMessageId: null,
                  hiddenFromDashboard: false,
                  createdAt: "2026-12-22T00:00:00.000Z",
                  updatedAt: "2026-12-22T00:00:00.000Z",
                  resolution: null,
                  editSession: null,
                  latestAnswer: null,
                },
                revisions: [],
              },
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              ok: true,
              requestId: "req_00000000",
              data: {
                projectId,
                cardId,
                status: "canceled",
                canceledAt: "2026-12-22T00:00:00.000Z",
                hiddenFromDashboard: false,
              },
            }),
          );
        }
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    try {
      const client = createRemoteClient({
        endpoint: `http://127.0.0.1:${port}/api/remote/agent`,
        secret: "a".repeat(43),
        projectId,
        expiresAt: "2026-12-22T00:15:00.000Z",
      });
      const tools = collect(client);
      const created = await tools.get("sprout_approval_create")!.execute("c-real-1", {
        kind: "blocking",
        title: "真实客户端",
        wait: false,
        questions: [
          {
            id: "q1",
            type: "multi_choice",
            html: "<p>选择</p>",
            options: [
              { id: "a", label: "A" },
              { id: "b", label: "B" },
            ],
          },
        ],
      });
      expect(created.isError).toBe(false);
      expect((created.details as { data: { cardId: string } }).data.cardId).toBe(cardId);
      const badGet = await tools.get("sprout_approval_get")!.execute("c-real-2", { cardId });
      expect(badGet.isError).toBe(true);
      expect((badGet.details as { outcome: string }).outcome).toBe("unknown");
      const canceled = await tools.get("sprout_approval_cancel")!.execute("c-real-3", { cardId });
      expect(canceled.isError).toBe(false);
      expect(calls).toBe(3);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
