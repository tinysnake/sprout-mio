import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { fail, ok, toAppError } from "../../contracts/result";
import { getRequestContext, REQUEST_ID_HEADER } from "../../server/request-context";
import { runtimeReady } from "../../server/runtime";
import { requireSession } from "../../server/session";
import { runCheck, startActivate, startDownload, updateStatus } from "../../server/update";

const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("check") }),
  z.object({ action: z.literal("download") }),
  z.object({ action: z.literal("activate") }),
]);

async function updateResponse(request: Request): Promise<Response> {
  const { requestId } = getRequestContext(request);
  const headers = { [REQUEST_ID_HEADER]: requestId, "cache-control": "no-store" };
  try {
    await runtimeReady;
    const session = await requireSession(request.headers, requestId);
    if (!session.ok) return Response.json(session, { status: 401, headers });
    if (request.method === "GET") {
      return Response.json(ok(await updateStatus(), requestId), { headers });
    }
    const parsed = actionSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return Response.json(fail(toAppError(parsed.error, requestId)), { status: 400, headers });
    }
    if (parsed.data.action === "check") {
      await runCheck();
      return Response.json(ok(await updateStatus(), requestId), { headers });
    }
    const result =
      parsed.data.action === "download" ? await startDownload() : await startActivate();
    if (!result.ok) {
      const status = result.code === "conflict" ? 409 : 500;
      return Response.json(fail({ code: result.code, message: result.message, requestId }), {
        status,
        headers,
      });
    }
    return Response.json(ok(await updateStatus(), requestId), { headers });
  } catch (error) {
    return Response.json(fail(toAppError(error, requestId)), { status: 500, headers });
  }
}

export const Route = createFileRoute("/api/update")({
  server: {
    handlers: {
      GET: ({ request }) => updateResponse(request),
      POST: ({ request }) => updateResponse(request),
    },
  },
});
