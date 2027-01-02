import { Readable } from "node:stream";
import { constants as zlibConstants, createBrotliCompress, createGzip } from "node:zlib";

export type ResponseCompressionEncoding = "br" | "gzip";

/** 声明字节数低于此阈值的正文不值得压缩。 */
const MIN_COMPRESS_BYTES = 1024;

/** 文本与结构化载荷才压缩；事件流、媒体、字体与二进制不压缩。 */
const COMPRESSIBLE_TYPE = new RegExp(
  [
    "^text\\/",
    "^application\\/(?:[\\w.+-]+\\+)?(?:json|xml|javascript|ecmascript)",
    "^application\\/x-www-form-urlencoded$",
    "^image\\/svg\\+xml$",
  ].join("|"),
  "i",
);

/** 按 RFC 9110 的 q 值选 br 或 gzip；两者都不被接受时返回 null。 */
export function selectResponseEncoding(
  acceptEncoding: string | null,
): ResponseCompressionEncoding | null {
  if (!acceptEncoding) return null;
  const qualities = new Map<string, number>();
  for (const raw of acceptEncoding.split(",")) {
    const [namePart, ...params] = raw.split(";");
    const name = namePart?.trim().toLowerCase();
    if (!name) continue;
    let quality = 1;
    for (const param of params) {
      const [key, value] = param.split("=");
      if (key?.trim().toLowerCase() !== "q") continue;
      const parsed = Number(value?.trim());
      quality = Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0;
    }
    const previous = qualities.get(name);
    if (previous === undefined || quality > previous) qualities.set(name, quality);
  }
  const qualityOf = (name: string) => qualities.get(name) ?? qualities.get("*") ?? 0;
  const gzip = qualityOf("gzip");
  const br = qualityOf("br");
  if (br <= 0 && gzip <= 0) return null;
  return br >= gzip ? "br" : "gzip";
}

function headerHasToken(value: string | null, token: string): boolean {
  if (!value) return false;
  return value.split(",").some((part) => part.trim().toLowerCase() === token);
}

function compressBody(
  body: ReadableStream<Uint8Array>,
  encoding: ResponseCompressionEncoding,
  sizeHint: number | null,
): ReadableStream<Uint8Array> {
  const source = Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);
  const compressor =
    encoding === "br"
      ? createBrotliCompress({
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
            ...(sizeHint !== null && sizeHint > 0 && sizeHint <= 0x7fffffff
              ? { [zlibConstants.BROTLI_PARAM_SIZE_HINT]: sizeHint }
              : {}),
          },
        })
      : createGzip({ level: 5 });
  const output = source.pipe(compressor);
  source.once("error", (error) => output.destroy(error));
  return Readable.toWeb(output) as unknown as ReadableStream<Uint8Array>;
}

/**
 * 出站响应压缩：仅压缩可压缩类型、可接受编码且带正文的响应。
 * 逐流压缩，不缓冲整份正文；SSE、范围请求与已编码响应原样返回。
 */
export function compressResponse(request: Request, response: Response): Response {
  if (request.method === "HEAD") return response;
  const encoding = selectResponseEncoding(request.headers.get("accept-encoding"));
  if (!encoding) return response;
  if (response.body === null) return response;
  const status = response.status;
  if (status < 200 || status === 204 || status === 205 || status === 206 || status === 304)
    return response;
  const headers = response.headers;
  if (headers.has("content-encoding")) return response;
  if (headers.has("content-range") || request.headers.has("range")) return response;
  if (headerHasToken(headers.get("cache-control"), "no-transform")) return response;
  const contentType = headers.get("content-type");
  if (!contentType) return response;
  const mime = contentType.split(";")[0]!.trim().toLowerCase();
  if (mime === "text/event-stream" || !COMPRESSIBLE_TYPE.test(mime)) return response;
  const declared = headers.get("content-length");
  const declaredBytes = declared === null ? null : Number.parseInt(declared, 10);
  if (
    declaredBytes !== null &&
    Number.isFinite(declaredBytes) &&
    declaredBytes < MIN_COMPRESS_BYTES
  )
    return response;
  const next = new Headers(headers);
  next.delete("content-length");
  next.set("content-encoding", encoding);
  const etag = next.get("etag");
  if (etag && !/^W\//i.test(etag)) next.set("etag", `W/${etag}`);
  const vary = next.get("vary");
  if (!headerHasToken(vary, "accept-encoding"))
    next.set("vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding");
  return new Response(
    compressBody(
      response.body,
      encoding,
      declaredBytes !== null && Number.isFinite(declaredBytes) ? declaredBytes : null,
    ),
    { status, statusText: response.statusText, headers: next },
  );
}
