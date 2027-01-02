import { describe, expect, it } from "vite-plus/test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { compressResponse, selectResponseEncoding } from "../src/server/response-compression";

const JSON_BODY = JSON.stringify({
  items: Array.from({ length: 200 }, (_, i) => ({ i, text: "x".repeat(20) })),
});

async function collect(response: Response): Promise<Buffer> {
  const reader = response.body!.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    chunks.push(next.value);
  }
  return Buffer.concat(chunks);
}

function jsonRequest(acceptEncoding?: string, init?: RequestInit): Request {
  return new Request("http://localhost/_serverFn/abc", {
    method: "POST",
    headers: acceptEncoding === undefined ? {} : { "accept-encoding": acceptEncoding },
    ...init,
  });
}

function jsonResponse(body: string = JSON_BODY, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

describe("selectResponseEncoding", () => {
  it("negotiates br and gzip with q-values and wildcard", () => {
    expect(selectResponseEncoding(null)).toBeNull();
    expect(selectResponseEncoding("identity")).toBeNull();
    expect(selectResponseEncoding("gzip")).toBe("gzip");
    expect(selectResponseEncoding("gzip, deflate, br")).toBe("br");
    expect(selectResponseEncoding("gzip;q=0.9, br;q=0.4")).toBe("gzip");
    expect(selectResponseEncoding("br;q=0, gzip")).toBe("gzip");
    expect(selectResponseEncoding("br;q=0, gzip;q=0")).toBeNull();
    expect(selectResponseEncoding("*")).toBe("br");
    expect(selectResponseEncoding("*;q=0.1, gzip;q=0.9")).toBe("gzip");
  });
});

describe("compressResponse", () => {
  it("brotli-compresses JSON and keeps the body lossless", async () => {
    const response = compressResponse(jsonRequest("gzip, deflate, br"), jsonResponse());
    expect(response.headers.get("content-encoding")).toBe("br");
    expect(response.headers.get("content-length")).toBeNull();
    expect(response.headers.get("vary")).toBe("Accept-Encoding");
    const compressed = await collect(response);
    expect(brotliDecompressSync(compressed).toString("utf8")).toBe(JSON_BODY);
    expect(compressed.byteLength).toBeLessThan(Buffer.byteLength(JSON_BODY));
  });

  it("gzip-compresses when br is not accepted", async () => {
    const response = compressResponse(jsonRequest("gzip"), jsonResponse());
    expect(response.headers.get("content-encoding")).toBe("gzip");
    const compressed = await collect(response);
    expect(gunzipSync(compressed).toString("utf8")).toBe(JSON_BODY);
  });

  it("compresses chunked responses without a declared content-length", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON_BODY.slice(0, 500)));
        controller.enqueue(new TextEncoder().encode(JSON_BODY.slice(500)));
        controller.close();
      },
    });
    const response = compressResponse(
      jsonRequest("br"),
      new Response(stream, { status: 200, headers: { "content-type": "application/json" } }),
    );
    expect(response.headers.get("content-encoding")).toBe("br");
    expect(await collect(response).then((buf) => brotliDecompressSync(buf).toString("utf8"))).toBe(
      JSON_BODY,
    );
  });

  it("weakens etag and preserves existing vary tokens", async () => {
    const response = compressResponse(
      jsonRequest("gzip"),
      jsonResponse(JSON_BODY, {
        etag: '"abc"',
        vary: "Origin",
        "content-length": String(Buffer.byteLength(JSON_BODY)),
      }),
    );
    expect(response.headers.get("etag")).toBe('W/"abc"');
    expect(response.headers.get("vary")).toBe("Origin, Accept-Encoding");
    expect(response.headers.get("content-length")).toBeNull();
  });

  it("leaves responses alone when compression is not applicable", async () => {
    const untyped = new Response(JSON_BODY);
    untyped.headers.delete("content-type");
    const cases: Array<[string, Request, Response]> = [
      ["no accept-encoding", jsonRequest(undefined), jsonResponse()],
      ["identity only", jsonRequest("identity"), jsonResponse()],
      ["q=0", jsonRequest("gzip;q=0, br;q=0"), jsonResponse()],
      [
        "HEAD",
        new Request("http://localhost/api", {
          method: "HEAD",
          headers: { "accept-encoding": "gzip" },
        }),
        jsonResponse(),
      ],
      [
        "event-stream",
        jsonRequest("gzip"),
        new Response("data: hi\n\n", { headers: { "content-type": "text/event-stream" } }),
      ],
      [
        "already encoded",
        jsonRequest("gzip"),
        jsonResponse(JSON_BODY, { "content-encoding": "br" }),
      ],
      ["small declared", jsonRequest("gzip"), jsonResponse("{}", { "content-length": "2" })],
      [
        "range request",
        jsonRequest("gzip", { headers: { "accept-encoding": "gzip", range: "bytes=0-10" } }),
        jsonResponse(),
      ],
      [
        "content-range",
        jsonRequest("gzip"),
        jsonResponse(JSON_BODY, { "content-range": "bytes 0-10/20" }),
      ],
      [
        "no-transform",
        jsonRequest("gzip"),
        jsonResponse(JSON_BODY, { "cache-control": "no-cache, no-transform" }),
      ],
      [
        "binary type",
        jsonRequest("gzip"),
        new Response(new Uint8Array(4096), { headers: { "content-type": "image/png" } }),
      ],
      ["missing type", jsonRequest("gzip"), untyped],
      ["204", jsonRequest("gzip"), new Response(null, { status: 204 })],
    ];
    for (const [name, request, response] of cases) {
      const out = compressResponse(request, response);
      expect(out, name).toBe(response);
      expect(out.headers.get("content-encoding"), name).toBe(
        name === "already encoded" ? "br" : null,
      );
    }
  });
});
