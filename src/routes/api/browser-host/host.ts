import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/browser-host/host")({
  server: {
    handlers: {
      GET: async () => {
        try {
          const { browserHostArtifactResponse } =
            await import("../../../server/browser-host-distribution");
          return await browserHostArtifactResponse();
        } catch {
          return new Response("BrowserHost artifact unavailable", { status: 503 });
        }
      },
    },
  },
});
