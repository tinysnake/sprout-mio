import { describe, expect, it } from "vite-plus/test";
import {
  BROWSER_SEARCH_URL_TEMPLATES,
  BrowserUrlNormalizationError,
  isBenchmarkingAddressHost,
  isBrowserUrlNormalizationError,
  isLocalLoopbackHost,
  isLoopbackHost,
  isLoopbackHostname,
  isPrivateNetworkHost,
  isSharedAddressSpaceHost,
  isTailnetHost,
  isWildcardHost,
  isValidSearchUrlTemplate,
  normalizeBrowserUrl,
  normalizeHostname,
  resolveAddressBarInput,
  resolveSearchUrlTemplate,
} from "../src/domain/browser-url";

function normalizationError(input: string): BrowserUrlNormalizationError {
  try {
    normalizeBrowserUrl(input);
  } catch (error) {
    expect(isBrowserUrlNormalizationError(error)).toBe(true);
    return error as BrowserUrlNormalizationError;
  }
  throw new Error(`Expected normalization to fail for ${JSON.stringify(input)}`);
}

describe("browser URL normalization", () => {
  it("uses http for loopback and https for other schemeless hosts", () => {
    expect(normalizeBrowserUrl("localhost:5173")).toBe("http://localhost:5173/");
    expect(normalizeBrowserUrl("127.0.0.1:3000/path")).toBe("http://127.0.0.1:3000/path");
    expect(normalizeBrowserUrl("127.0.0.2:3000/path")).toBe("http://127.0.0.2:3000/path");
    expect(normalizeBrowserUrl("0.0.0.0?debug=1")).toBe("http://0.0.0.0/?debug=1");
    expect(normalizeBrowserUrl("[::1]:3000")).toBe("http://[::1]:3000/");
    expect(normalizeBrowserUrl("app.localhost:5173")).toBe("http://app.localhost:5173/");
    expect(normalizeBrowserUrl("localhost./health")).toBe("http://localhost./health");
    expect(normalizeBrowserUrl("127.0.0.2.example.com:3000")).toBe(
      "https://127.0.0.2.example.com:3000/",
    );
    expect(normalizeBrowserUrl("example.com")).toBe("https://example.com/");
    expect(normalizeBrowserUrl("https://example.com/a b")).toBe("https://example.com/a%20b");
    expect(normalizeBrowserUrl("  github.com  ")).toBe("https://github.com/");
  });

  it("preserves an explicit HTTP port on a loopback host", () => {
    expect(normalizeBrowserUrl("localhost:443")).toBe("http://localhost:443/");
    expect(normalizeBrowserUrl("http://localhost:3000")).toBe("http://localhost:3000/");
  });

  it("rejects empty, malformed, and non-web URLs without leaking raw input", () => {
    const empty = normalizationError("   ");
    expect(empty.reason).toBe("empty");
    expect(empty.inputLength).toBe(3);
    expect(empty.protocol).toBeUndefined();

    const malformed = normalizationError("https://user:pw@exa mple.com/#token");
    expect(malformed.reason).toBe("parse");
    expect(malformed.cause).toBeInstanceOf(Error);
    expect(malformed.message).not.toContain("pw");
    expect(malformed.message).not.toContain("token");
    expect(malformed.message).toContain("https:");

    for (const scheme of ["javascript:", "data:", "file:", "mailto:", "ws:", "wss:", "ftp:"]) {
      const error = normalizationError(`${scheme}secret-value`);
      expect(error.reason).toBe("unsupported-protocol");
      expect(error.protocol).toBe(scheme);
      expect(error.message).not.toContain("secret-value");
    }
    expect(() => normalizeBrowserUrl("http://bad host")).toThrow(BrowserUrlNormalizationError);
  });
});

describe("browser address bar resolution", () => {
  it("resolves URLs, loopback hosts, private hosts, and protocol-relative input", () => {
    expect(resolveAddressBarInput("localhost:5173")).toBe("http://localhost:5173/");
    expect(resolveAddressBarInput("127.0.0.1:3000/path")).toBe("http://127.0.0.1:3000/path");
    expect(resolveAddressBarInput("//127.0.0.1:44605/health")).toBe(
      "http://127.0.0.1:44605/health",
    );
    expect(resolveAddressBarInput("my-box.tailnet.ts.net")).toBe("https://my-box.tailnet.ts.net/");
    expect(resolveAddressBarInput("cnn.com")).toBe("https://cnn.com/");
    expect(resolveAddressBarInput("devbox:8080")).toBe("https://devbox:8080/");
    expect(resolveAddressBarInput("192.168.1.5:3000")).toBe("https://192.168.1.5:3000/");
    expect(resolveAddressBarInput("[::1]:3000")).toBe("http://[::1]:3000/");
    expect(resolveAddressBarInput("app.localhost:5173")).toBe("http://app.localhost:5173/");
    expect(resolveAddressBarInput("localhost?q=a b")).toBe("http://localhost/?q=a%20b");
    expect(resolveAddressBarInput("localhost:3000?q=a b")).toBe("http://localhost:3000/?q=a%20b");
    expect(resolveAddressBarInput("app.localhost/hello world")).toBe(
      "http://app.localhost/hello%20world",
    );
    expect(resolveAddressBarInput("//alice@example.com")).toBe("https://alice@example.com/");
    expect(resolveAddressBarInput("alice@localhost")).toBe("http://alice@localhost/");
    expect(resolveAddressBarInput("intranet\\report.pdf")).toBe("https://intranet/report.pdf");
  });

  it("searches text, emails, unknown schemes, and non-host input", () => {
    expect(resolveAddressBarInput("weather")).toBe("https://duckduckgo.com/?q=weather");
    expect(resolveAddressBarInput("how to center a div")).toBe(
      "https://duckduckgo.com/?q=how%20to%20center%20a%20div",
    );
    expect(resolveAddressBarInput("what is cnn.com/html")).toBe(
      "https://duckduckgo.com/?q=what%20is%20cnn.com%2Fhtml",
    );
    expect(resolveAddressBarInput("localhost:3000 is not responding")).toBe(
      "https://duckduckgo.com/?q=localhost%3A3000%20is%20not%20responding",
    );
    expect(resolveAddressBarInput("10.0.0.0/8 vs 172.16.0.0/12")).toBe(
      "https://duckduckgo.com/?q=10.0.0.0%2F8%20vs%20172.16.0.0%2F12",
    );
    expect(resolveAddressBarInput("16:9/4:3 ratio")).toBe(
      "https://duckduckgo.com/?q=16%3A9%2F4%3A3%20ratio",
    );
    expect(resolveAddressBarInput("std::vector")).toBe("https://duckduckgo.com/?q=std%3A%3Avector");
    expect(resolveAddressBarInput("re:invent")).toBe("https://duckduckgo.com/?q=re%3Ainvent");
    expect(resolveAddressBarInput("alice@example.com")).toBe(
      "https://duckduckgo.com/?q=alice%40example.com",
    );
    expect(resolveAddressBarInput("note: buy milk")).toBe(
      "https://duckduckgo.com/?q=note%3A%20buy%20milk",
    );
    expect(resolveAddressBarInput("a&b")).toBe("https://duckduckgo.com/?q=a%26b");
  });

  it("uses a custom search template and rejects explicit non-web schemes", () => {
    const template = "https://search.example/?q=%s";
    expect(resolveAddressBarInput("hello world", template)).toBe(
      "https://search.example/?q=hello%20world",
    );
    expect(() => resolveAddressBarInput("mailto:alice@example.com")).toThrow(
      BrowserUrlNormalizationError,
    );
    const error = normalizationError("mailto:alice@example.com");
    expect(error.reason).toBe("unsupported-protocol");
    expect(error.protocol).toBe("mailto:");
  });

  it("validates search templates and falls back to DuckDuckGo", () => {
    expect(isValidSearchUrlTemplate("https://search.example/?q=%s")).toBe(true);
    expect(isValidSearchUrlTemplate("http://search.example/search?q=%s#top")).toBe(true);
    expect(isValidSearchUrlTemplate("https://search.example/")).toBe(false);
    expect(isValidSearchUrlTemplate("javascript:alert(%s)")).toBe(false);
    expect(isValidSearchUrlTemplate("https://%s.example.com/?q=x")).toBe(false);
    expect(isValidSearchUrlTemplate("https://user:%s@search.example/?q=x")).toBe(false);

    expect(
      resolveSearchUrlTemplate({
        browserSearchEngine: "google",
        browserCustomSearchUrl: "https://ignored.example/?q=%s",
      }),
    ).toBe(BROWSER_SEARCH_URL_TEMPLATES.google);
    expect(
      resolveSearchUrlTemplate({
        browserSearchEngine: "custom",
        browserCustomSearchUrl: "  https://search.example/?q=%s  ",
      }),
    ).toBe("https://search.example/?q=%s");
    expect(
      resolveSearchUrlTemplate({
        browserSearchEngine: "custom",
        browserCustomSearchUrl: "not-a-template",
      }),
    ).toBe(BROWSER_SEARCH_URL_TEMPLATES.duckduckgo);
  });
});

describe("browser host classification", () => {
  it("normalizes hostnames and identifies loopback and wildcard hosts", () => {
    expect(normalizeHostname("[::1]")).toBe("::1");
    expect(normalizeHostname("LOCALHOST...")).toBe("localhost");
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("example.com")).toBe(false);
    expect(isLoopbackHost("[::]")).toBe(false);
    expect(isWildcardHost("0.0.0.0")).toBe(true);
    expect(isWildcardHost("::")).toBe(true);
    expect(isWildcardHost("[::]")).toBe(true);
    expect(isWildcardHost("localhost")).toBe(false);
    expect(isWildcardHost(undefined)).toBe(false);
    expect(isLocalLoopbackHost("LOCALHOST.")).toBe(true);
    expect(isLocalLoopbackHost("127.0.0.2")).toBe(true);
    expect(isLocalLoopbackHost("::1")).toBe(true);
    expect(isLocalLoopbackHost("192.168.1.1")).toBe(false);
    expect(isLoopbackHostname("app.localhost")).toBe(true);
    expect(isLoopbackHostname("0.0.0.0")).toBe(true);
    expect(isLoopbackHostname("example.com")).toBe(false);
  });

  it("classifies private, shared, benchmarking, and tailnet addresses", () => {
    for (const host of [
      "localhost",
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.0.1",
      "169.254.1.2",
      "100.64.0.1",
      "100.127.255.254",
      "198.18.0.1",
      "198.19.255.254",
      "::",
      "::1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "::ffff:10.0.0.1",
      "::ffff:7f00:1",
      "app.localhost",
      "printer.local",
      "home.arpa",
      "box.ts.net",
      "intranet",
    ]) {
      expect(isPrivateNetworkHost(host), host).toBe(true);
    }
    for (const host of [
      "example.com",
      "8.8.8.8",
      "172.32.0.1",
      "100.63.255.255",
      "198.20.0.1",
      "::ffff:8.8.8.8",
      "2001:4860:4860::8888",
      "localhost.com",
    ]) {
      expect(isPrivateNetworkHost(host), host).toBe(false);
    }

    expect(isTailnetHost("box.tailnet.ts.net")).toBe(true);
    expect(isTailnetHost("box.ts.net.")).toBe(true);
    expect(isTailnetHost("fd7a:115c:a1e0::1")).toBe(true);
    expect(isTailnetHost("100.64.0.1")).toBe(false);
    expect(isTailnetHost("example.com")).toBe(false);

    expect(isSharedAddressSpaceHost("100.64.0.1")).toBe(true);
    expect(isSharedAddressSpaceHost("100.127.255.254")).toBe(true);
    expect(isSharedAddressSpaceHost("100.63.0.1")).toBe(false);
    expect(isSharedAddressSpaceHost("100.128.0.1")).toBe(false);
    expect(isSharedAddressSpaceHost("::ffff:100.64.0.1")).toBe(false);

    expect(isBenchmarkingAddressHost("198.18.0.1")).toBe(true);
    expect(isBenchmarkingAddressHost("198.19.255.254")).toBe(true);
    expect(isBenchmarkingAddressHost("198.20.0.1")).toBe(false);
    expect(isBenchmarkingAddressHost("198.17.0.1")).toBe(false);
  });
});
