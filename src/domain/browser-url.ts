import type { BrowserSearchEngine } from "../contracts/browser";
import type { BrowserAutomationNavigateInput } from "../contracts/browser-automation";

export type BrowserUrlNormalizationReason = "empty" | "parse" | "unsupported-protocol";

export class BrowserUrlNormalizationError extends Error {
  readonly _tag = "BrowserUrlNormalizationError";
  readonly inputLength: number;
  readonly reason: BrowserUrlNormalizationReason;
  readonly protocol: string | undefined;
  override readonly cause: unknown;

  constructor(options: {
    readonly inputLength: number;
    readonly reason: BrowserUrlNormalizationReason;
    readonly protocol?: string;
    readonly cause?: unknown;
  }) {
    const protocol = options.protocol === undefined ? "" : `: ${options.protocol}`;
    super(
      `Invalid browser URL (${options.reason}${protocol}; input length ${options.inputLength}). Use an http(s) URL or a schemeless host such as localhost:5173. With browser_open, omit url when creating a new tab to open a blank tab.`,
    );
    this.name = "BrowserUrlNormalizationError";
    this.inputLength = options.inputLength;
    this.reason = options.reason;
    this.protocol = options.protocol;
    this.cause = options.cause;
  }
}

export function isBrowserUrlNormalizationError(
  error: unknown,
): error is BrowserUrlNormalizationError {
  return error instanceof BrowserUrlNormalizationError;
}

export function resolveBrowserTarget(
  target: NonNullable<BrowserAutomationNavigateInput["target"]>,
): string {
  if (target.kind === "url") return normalizeBrowserUrl(target.url);
  const protocol = target.protocol ?? "http";
  const path =
    target.path === undefined ? "/" : target.path.startsWith("/") ? target.path : `/${target.path}`;
  return normalizeBrowserUrl(`${protocol}://localhost:${target.port}${path}`);
}

export function browserUrlProtocol(rawUrl: string): string | undefined {
  return /^([A-Za-z][A-Za-z\d+.-]*):/.exec(rawUrl)?.[1]?.toLowerCase().concat(":");
}

const LOCALHOST_NAME = String.raw`(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)*localhost\.?`;
const LOCALHOST_NAME_PATTERN = new RegExp(`^${LOCALHOST_NAME}$`, "i");
const ADDRESS_HOST_PATTERN = new RegExp(
  String.raw`^(?:${LOCALHOST_NAME}|\d{1,3}(?:\.\d{1,3}){3}|\[[\da-f:.]+\])$`,
  "i",
);
const BARE_EMAIL_PATTERN = /^[^\s@:/?#\\]+@(?:[^\s@:/?#\\.]+\.)+\p{L}[^\s@:/?#\\.]*\.?$/u;
const BARE_HOST_PORT_PATTERN = /^[^/?#:@]+:\d+(?:[/?#]|$)/;
const URL_SCHEME_WITH_AUTHORITY_PATTERN = /^(?:[a-z][a-z\d+.-]*:\/\/|https?:\/)/i;
const PROTOCOL_RELATIVE_AUTHORITY_PATTERN = /^\/\/[^/?#\\\s]/;
const LOOPBACK_PREFIX_PATTERN = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::|\/|$)/i;

const KNOWN_NON_WEB_SCHEMES: ReadonlySet<string> = new Set([
  "about:",
  "blob:",
  "chrome:",
  "data:",
  "file:",
  "ftp:",
  "javascript:",
  "mailto:",
  "sms:",
  "ssh:",
  "tel:",
  "view-source:",
  "ws:",
  "wss:",
]);

/** Address bar search URL templates; `%s` is replaced with the encoded query. */
export const BROWSER_SEARCH_URL_TEMPLATES = {
  duckduckgo: "https://duckduckgo.com/?q=%s",
  google: "https://www.google.com/search?q=%s",
  bing: "https://www.bing.com/search?q=%s",
  brave: "https://search.brave.com/search?q=%s",
  kagi: "https://kagi.com/search?q=%s",
  ecosia: "https://www.ecosia.org/search?q=%s",
} satisfies Record<Exclude<BrowserSearchEngine, "custom">, string>;

export function fillSearchUrlTemplate(template: string, query: string): string {
  return template.replaceAll("%s", encodeURIComponent(query));
}

export function isValidSearchUrlTemplate(template: string): boolean {
  if (!template.includes("%s")) return false;
  try {
    const authority = (url: URL) => `${url.username}:${url.password}@${url.host}`;
    const url = new URL(fillSearchUrlTemplate(template, "a"));
    const other = new URL(fillSearchUrlTemplate(template, "b"));
    return (
      (url.protocol === "http:" || url.protocol === "https:") && authority(url) === authority(other)
    );
  } catch {
    return false;
  }
}

export function resolveSearchUrlTemplate(settings: {
  readonly browserSearchEngine: BrowserSearchEngine;
  readonly browserCustomSearchUrl: string;
}): string {
  if (settings.browserSearchEngine !== "custom") {
    return BROWSER_SEARCH_URL_TEMPLATES[settings.browserSearchEngine];
  }
  const custom = settings.browserCustomSearchUrl.trim();
  return isValidSearchUrlTemplate(custom) ? custom : BROWSER_SEARCH_URL_TEMPLATES.duckduckgo;
}

export function resolveAddressBarInput(
  rawInput: string,
  searchUrlTemplate: string = BROWSER_SEARCH_URL_TEMPLATES.duckduckgo,
): string {
  const trimmed = rawInput.trim();
  if (URL_SCHEME_WITH_AUTHORITY_PATTERN.test(trimmed) || trimmed.length === 0)
    return normalizeBrowserUrl(trimmed);
  const protocolRelative = PROTOCOL_RELATIVE_AUTHORITY_PATTERN.test(trimmed);
  const address = protocolRelative ? trimmed.slice(2) : trimmed;
  if (/\s/.test(address)) {
    const [, host, port] = /^([^/?#:@]+|\[[^/?#@]+\])(:\d+)?[/?#]/.exec(address) ?? [];
    const hostPattern = port === undefined ? LOCALHOST_NAME_PATTERN : ADDRESS_HOST_PATTERN;
    if (host !== undefined && hostPattern.test(host)) {
      try {
        return normalizeBrowserUrl(trimmed);
      } catch {}
    }
  } else {
    const protocol = browserUrlProtocol(trimmed);
    if (
      protocol !== undefined &&
      (KNOWN_NON_WEB_SCHEMES.has(protocol) || !BARE_HOST_PORT_PATTERN.test(trimmed))
    ) {
      if (protocol === "http:" || protocol === "https:") return normalizeBrowserUrl(trimmed);
      if (KNOWN_NON_WEB_SCHEMES.has(protocol)) {
        throw new BrowserUrlNormalizationError({
          inputLength: rawInput.length,
          reason: "unsupported-protocol",
          protocol,
        });
      }
      return fillSearchUrlTemplate(searchUrlTemplate, trimmed);
    }
    if (!protocolRelative && BARE_EMAIL_PATTERN.test(address)) {
      let loopback = false;
      try {
        loopback = isLoopbackHostname(new URL(`https://${address}`).hostname);
      } catch {}
      if (!loopback) return fillSearchUrlTemplate(searchUrlTemplate, trimmed);
    }
    const authority = address.split(/[/?#]/, 1)[0] ?? "";
    const host = authority.replace(/^[^@]*@/, "").replace(/:\d+$/, "");
    const hasPort = host.length < authority.replace(/^[^@]*@/, "").length;
    if (hasPort || ADDRESS_HOST_PATTERN.test(host) || /^[^.]+(?:\.[^.]+)+\.?$/.test(host)) {
      try {
        return normalizeBrowserUrl(trimmed);
      } catch {}
    }
  }
  return fillSearchUrlTemplate(searchUrlTemplate, trimmed);
}

export function normalizeBrowserUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw new BrowserUrlNormalizationError({ inputLength: rawUrl.length, reason: "empty" });
  }
  const explicitProtocol = browserUrlProtocol(trimmed);
  if (explicitProtocol !== undefined && KNOWN_NON_WEB_SCHEMES.has(explicitProtocol)) {
    throw new BrowserUrlNormalizationError({
      inputLength: rawUrl.length,
      reason: "unsupported-protocol",
      protocol: explicitProtocol,
    });
  }
  const useHttp = LOOPBACK_PREFIX_PATTERN.test(trimmed);
  const hasExplicitScheme =
    URL_SCHEME_WITH_AUTHORITY_PATTERN.test(trimmed) ||
    ((explicitProtocol === "http:" || explicitProtocol === "https:") &&
      !BARE_HOST_PORT_PATTERN.test(trimmed));
  const candidate = hasExplicitScheme ? trimmed : `${useHttp ? "http" : "https"}://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch (cause) {
    throw new BrowserUrlNormalizationError({
      inputLength: rawUrl.length,
      reason: "parse",
      protocol: browserUrlProtocol(candidate),
      cause,
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BrowserUrlNormalizationError({
      inputLength: rawUrl.length,
      reason: "unsupported-protocol",
      protocol: parsed.protocol,
    });
  }
  if (!hasExplicitScheme && !useHttp && isLoopbackHostname(parsed.hostname)) {
    return new URL(`http://${trimmed}`).href;
  }
  return parsed.href;
}

export const normalizeHostname = (host: string): string => {
  const name = host.toLowerCase().replace(/^\[|\]$/g, "");
  let end = name.length;
  while (name[end - 1] === ".") end -= 1;
  return name.slice(0, end);
};

const parseIpv4Address = (host: string): readonly number[] | null => {
  const parts = normalizeHostname(host).split(".").map(Number);
  return parts.length === 4 &&
    parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
    ? parts
    : null;
};

export const isLocalLoopbackHost = (host: string): boolean => {
  const normalized = normalizeHostname(host);
  if (normalized === "localhost" || normalized === "::1") return true;
  return parseIpv4Address(normalized)?.[0] === 127;
};

export const isWildcardHost = (host: string | undefined): boolean =>
  host === "0.0.0.0" || host === "::" || host === "[::]";

export function isLoopbackHostname(hostname: string): boolean {
  return (
    isLocalLoopbackHost(hostname) ||
    isWildcardHost(hostname) ||
    normalizeHostname(hostname).endsWith(".localhost")
  );
}
