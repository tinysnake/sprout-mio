import { z } from "zod";
import {
  BROWSER_HOST_PROTOCOL_VERSION,
  browserHostArchSchema,
  browserHostPlatformSchema,
  browserHostVersionSchema,
  type BrowserHostArch,
  type BrowserHostCapabilityReason,
} from "./browser-host";

export const CONTAINER_BROWSER_ROOT = "/opt/sprout-browser";
export const CONTAINER_BROWSER_TMP_ROOT = "/tmp/sprout-browser";
export const CONTAINER_BROWSER_VOLUME_LABEL = "sprout.browser";
export const CONTAINER_BROWSER_PROTOCOL_LABEL = "sprout.browser.protocol";
export const CONTAINER_BROWSER_VOLUME_DRIVER = "local";
export const CONTAINER_BROWSER_METADATA_SCHEMA_VERSION = 1;

const metadataRelativePathSchema = z
  .string()
  .min(1)
  .max(240)
  .refine((value) => {
    if (value.startsWith("/") || value.includes("\\") || value.includes("\0")) return false;
    if (/[\r\n]/.test(value)) return false;
    const segments = value.split("/");
    return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
  }, "Browser root paths must be safe relative paths.");

export const containerBrowserMetadataSchema = z.strictObject({
  schemaVersion: z.literal(CONTAINER_BROWSER_METADATA_SCHEMA_VERSION),
  protocolVersion: z.number().int().min(1),
  platform: browserHostPlatformSchema,
  arch: browserHostArchSchema,
  hostVersion: browserHostVersionSchema,
  browserVersion: browserHostVersionSchema,
  paths: z.strictObject({
    node: metadataRelativePathSchema,
    entry: metadataRelativePathSchema,
    executable: metadataRelativePathSchema,
  }),
});
export type ContainerBrowserMetadata = z.infer<typeof containerBrowserMetadataSchema>;

export const containerBrowserVolumeNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, "Browser volume must be a Docker named volume.");

export type ContainerBrowserCapability =
  | {
      state: "ready";
      containerId: string;
      runtimeRoot: string;
      nodePath: string;
      entryPath: string;
      executablePath: string;
      hostVersion: string;
      browserVersion: string;
      platform: "linux";
      arch: BrowserHostArch;
    }
  | {
      state: "unavailable";
      reason: BrowserHostCapabilityReason;
      message: string;
    };

export function containerBrowserVolumeLabels(): Record<string, string> {
  return {
    [CONTAINER_BROWSER_VOLUME_LABEL]: "true",
    [CONTAINER_BROWSER_PROTOCOL_LABEL]: String(BROWSER_HOST_PROTOCOL_VERSION),
  };
}
