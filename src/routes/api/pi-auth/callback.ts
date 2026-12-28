import { createFileRoute } from "@tanstack/react-router";

async function handleCallback(request: Request): Promise<Response> {
  const { handlePiAuthCallback } = await import("../../../server/pi-host/provider-login");
  return handlePiAuthCallback(request);
}

export const Route = createFileRoute("/api/pi-auth/callback")({
  server: {
    handlers: {
      GET: ({ request }) => handleCallback(request),
    },
  },
});
