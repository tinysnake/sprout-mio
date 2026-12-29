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

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1"]);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host) || host === "[::1]";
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

const parseIpv4MappedIpv6Address = (host: string): readonly number[] | null => {
  const normalized = normalizeHostname(host);
  if (!normalized.startsWith("::ffff:")) return null;
  const suffix = normalized.slice("::ffff:".length);
  const dotted = parseIpv4Address(suffix);
  if (dotted) return dotted;
  const hextets = suffix.split(":");
  if (hextets.length !== 2 || hextets.some((part) => !/^[\da-f]{1,4}$/u.test(part))) return null;
  const high = Number.parseInt(hextets[0]!, 16);
  const low = Number.parseInt(hextets[1]!, 16);
  return [high >>> 8, high & 0xff, low >>> 8, low & 0xff];
};

const parseIpv6Address = (host: string): readonly number[] | null => {
  const normalized = normalizeHostname(host);
  if (!normalized.includes(":")) return null;
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves[1] ? halves[1].split(":") : [];
  if ([...head, ...tail].some((part) => !/^[\da-f]{1,4}$/u.test(part))) return null;
  const missing = 8 - head.length - tail.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  return [...head, ...Array.from({ length: missing }, () => "0"), ...tail].map((part) =>
    Number.parseInt(part, 16),
  );
};

const ipv6PrefixMatches = (
  address: readonly number[],
  prefix: readonly number[],
  prefixLength: number,
): boolean => {
  const fullHextets = Math.floor(prefixLength / 16);
  if (address.slice(0, fullHextets).some((part, index) => part !== prefix[index])) return false;
  const remainingBits = prefixLength % 16;
  if (remainingBits === 0) return true;
  const mask = (0xffff << (16 - remainingBits)) & 0xffff;
  return (address[fullHextets]! & mask) === (prefix[fullHextets]! & mask);
};

const isPrivateIpv4Address = (parts: readonly number[]): boolean =>
  parts[0] === 0 ||
  parts[0] === 10 ||
  parts[0] === 127 ||
  (parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127) ||
  (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) ||
  (parts[0] === 192 && parts[1] === 168) ||
  (parts[0] === 169 && parts[1] === 254) ||
  (parts[0] === 198 && parts[1]! >= 18 && parts[1]! <= 19);

export const isLocalLoopbackHost = (host: string): boolean => {
  const normalized = normalizeHostname(host);
  if (normalized === "localhost" || normalized === "::1") return true;
  return parseIpv4Address(normalized)?.[0] === 127;
};

export const isTailnetHost = (host: string): boolean => {
  const normalized = normalizeHostname(host);
  if (normalized.endsWith(".ts.net")) return true;
  const ipv6 = parseIpv6Address(normalized);
  return ipv6 !== null && ipv6PrefixMatches(ipv6, [0xfd7a, 0x115c, 0xa1e0, 0, 0, 0, 0, 0], 48);
};

export const isSharedAddressSpaceHost = (host: string): boolean => {
  const parts = parseIpv4Address(host);
  return parts !== null && parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127;
};

export const isBenchmarkingAddressHost = (host: string): boolean => {
  const parts = parseIpv4Address(host);
  return parts !== null && parts[0] === 198 && parts[1]! >= 18 && parts[1]! <= 19;
};

export const isPrivateNetworkHost = (host: string): boolean => {
  const normalized = normalizeHostname(host);
  if (
    normalized === "::" ||
    isLocalLoopbackHost(normalized) ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local") ||
    normalized === "home.arpa" ||
    normalized.endsWith(".home.arpa") ||
    (!normalized.includes(".") && !normalized.includes(":"))
  ) {
    return true;
  }
  if (normalized.endsWith(".ts.net")) return true;
  const parts = parseIpv4Address(normalized) ?? parseIpv4MappedIpv6Address(normalized);
  if (parts) return isPrivateIpv4Address(parts);
  const firstIpv6Token = normalized.split(":", 1)[0] ?? "";
  if (!normalized.includes(":") || !/^[\da-f]{1,4}$/u.test(firstIpv6Token)) return false;
  const firstIpv6Hextet = Number.parseInt(firstIpv6Token, 16);
  return (
    Number.isInteger(firstIpv6Hextet) &&
    ((firstIpv6Hextet & 0xfe00) === 0xfc00 || (firstIpv6Hextet & 0xffc0) === 0xfe80)
  );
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
