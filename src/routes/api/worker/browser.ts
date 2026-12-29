import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/worker/browser")({
  server: {
    handlers: {
      POST: async ({ request }) =>
        (await import("../../../server/worker-gateway")).workerResponse("browser", request),
    },
  },
});
