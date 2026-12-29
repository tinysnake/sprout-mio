import { createFileRoute } from "@tanstack/react-router";
import { browserCommandResponse, browserEventsResponse } from "../../../server/browser/transport";

export const Route = createFileRoute("/api/browser/events")({
  server: {
    handlers: {
      GET: ({ request }) => browserEventsResponse(request),
      POST: ({ request }) => browserCommandResponse(request),
    },
  },
});
