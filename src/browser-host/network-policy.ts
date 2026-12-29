import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  isBenchmarkingAddressHost,
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  isSharedAddressSpaceHost,
  isTailnetHost,
  isWildcardHost,
  normalizeHostname,
} from "../domain/browser-url.ts";

export type BrowserNetworkDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: string;
      readonly host: string;
      readonly address?: string;
    };

const blockedAddress = (address: string): string | null => {
  const host = normalizeHostname(address);
  if (isLocalLoopbackHost(host) || isWildcardHost(host)) return null;
  if (
    isPrivateNetworkHost(host) ||
    isTailnetHost(host) ||
    isSharedAddressSpaceHost(host) ||
    isBenchmarkingAddressHost(host)
  ) {
    return "private, link-local, or shared address";
  }
  const version = isIP(host);
  if (version === 4) {
    const parts = host.split(".").map(Number);
    const first = parts[0]!;
    if (first >= 224 || first === 0) return "reserved or multicast address";
    if (first === 192 && parts[1] === 0 && parts[2] === 0) return "reserved address";
    if (first === 192 && parts[1] === 0 && parts[2] === 2) return "documentation address";
    if (first === 198 && parts[1] === 51 && parts[2] === 100) return "documentation address";
    if (first === 203 && parts[1] === 0 && parts[2] === 113) return "documentation address";
    if (first === 198 && parts[1] === 18 && (parts[2] === 0 || parts[2] === 1))
      return "benchmarking address";
    if (first === 198 && parts[1] === 19) return "benchmarking address";
  }
  if (version === 6) {
    if (host.startsWith("ff")) return "multicast address";
    if (host.startsWith("2001:db8:")) return "documentation address";
  }
  return null;
};

const loopbackName = (host: string): boolean => host === "localhost" || host.endsWith(".localhost");

/**
 * Network boundary for browser egress: loopback stays reachable for services
 * inside the environment; private, link-local, shared, tailnet, benchmark,
 * reserved, and multicast targets are refused. Hostnames are resolved here so
 * a public name cannot point at an internal address.
 */
export async function checkBrowserNetworkUrl(rawUrl: string): Promise<BrowserNetworkDecision> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { allowed: false, reason: "invalid url", host: "" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { allowed: true };
  const host = normalizeHostname(url.hostname);
  if (host.length === 0) return { allowed: false, reason: "missing host", host };
  if (isLocalLoopbackHost(host) || loopbackName(host) || isWildcardHost(host))
    return { allowed: true };
  if (isIP(host) !== 0) {
    const reason = blockedAddress(host);
    return reason ? { allowed: false, reason, host, address: host } : { allowed: true };
  }
  if (!host.includes(".")) return { allowed: false, reason: "single-label host", host };
  let addresses: { address: string; family: number }[];
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    return { allowed: true };
  }
  for (const entry of addresses) {
    const reason = blockedAddress(entry.address);
    if (reason) return { allowed: false, reason, host, address: entry.address };
    if (isLocalLoopbackHost(normalizeHostname(entry.address))) {
      return {
        allowed: false,
        reason: "hostname resolves to loopback",
        host,
        address: entry.address,
      };
    }
  }
  return { allowed: true };
}
