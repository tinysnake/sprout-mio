import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/browser-host/manifest")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        try {
          const { browserHostManifestForOrigin } =
            await import("../../../server/browser-host-distribution");
          const origin = new URL(request.url).origin;
          return Response.json(await browserHostManifestForOrigin(origin), {
            headers: { "cache-control": "no-store" },
          });
        } catch (error) {
          return Response.json(
            { error: error instanceof Error ? error.message : "manifest_unavailable" },
            { status: 503, headers: { "cache-control": "no-store" } },
          );
        }
      },
    },
  },
});
