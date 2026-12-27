import { createFileRoute } from "@tanstack/react-router";

const CREDENTIAL_AUTH_PATHS = new Set([
  "/api/auth/sign-in/email",
  "/api/auth/sign-up/email",
  "/api/auth/change-password",
  "/api/auth/reset-password",
]);

const MAX_CREDENTIAL_BODY_BYTES = 64 * 1024;

function credentialPathname(request: Request): string {
  const pathname = new URL(request.url).pathname;
  return pathname.replace(/\/+$/, "") || "/";
}

async function readCredentialBody(
  request: Request,
): Promise<Uint8Array<ArrayBuffer> | Response | null> {
  if (request.method === "GET" || request.method === "HEAD") return null;
  const declared = request.headers.get("content-length");
  if (
    declared !== null &&
    Number.isFinite(Number(declared)) &&
    Number(declared) > MAX_CREDENTIAL_BODY_BYTES
  ) {
    return new Response("Payload Too Large", { status: 413 });
  }
  if (!request.body) return new Uint8Array(new ArrayBuffer(0));
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_CREDENTIAL_BODY_BYTES) {
      await reader.cancel();
      return new Response("Payload Too Large", { status: 413 });
    }
    chunks.push(value);
  }
  const body = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

async function handleAuth(request: Request): Promise<Response> {
  const { auth } = await import("../../../lib/auth");
  if (!CREDENTIAL_AUTH_PATHS.has(credentialPathname(request))) return auth.handler(request);
  const body = await readCredentialBody(request);
  if (body instanceof Response) return body;
  const buffered =
    body === null
      ? request
      : new Request(request.url, {
          method: request.method,
          headers: request.headers,
          body: body.byteLength === 0 ? undefined : body,
          signal: request.signal,
        });
  const { withCredentialLock } = await import("../../../lib/credential-lock");
  return withCredentialLock(() => auth.handler(buffered));
}

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: {
      GET: async ({ request }) => handleAuth(request),
      POST: async ({ request }) => handleAuth(request),
    },
  },
});
