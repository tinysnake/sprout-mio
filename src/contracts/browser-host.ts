import { z } from "zod";
import {
  BROWSER_AUTOMATION_SERVER_OPERATIONS,
  browserAutomationOperationSchema,
} from "./browser-automation";
import { browserServerEpochSchema } from "./browser";
import {
  browserAutomationRequestSchema,
  browserAutomationResponseSchema,
} from "./browser-automation";
import { environmentIdSchema } from "./ids";

export const BROWSER_HOST_PROTOCOL_VERSION = 1;

export const BROWSER_HOST_PLATFORMS = ["darwin", "linux", "win32"] as const;
export const browserHostPlatformSchema = z.enum(BROWSER_HOST_PLATFORMS);
export type BrowserHostPlatform = z.infer<typeof browserHostPlatformSchema>;

export const BROWSER_HOST_ARCHS = ["arm64", "x64"] as const;
export const browserHostArchSchema = z.enum(BROWSER_HOST_ARCHS);
export type BrowserHostArch = z.infer<typeof browserHostArchSchema>;

export const BROWSER_HOST_VERSION_MAX_LENGTH = 80;
export const browserHostVersionSchema = z
  .string()
  .trim()
  .min(1)
  .max(BROWSER_HOST_VERSION_MAX_LENGTH);

export const browserHostSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
export const browserHostArtifactUrlSchema = z
  .url()
  .refine(
    (value) => value.startsWith("http://") || value.startsWith("https://"),
    "Artifact URL must use http or https.",
  );

export const browserHostPackageSchema = z.strictObject({
  version: browserHostVersionSchema,
  url: browserHostArtifactUrlSchema,
  sha256: browserHostSha256Schema,
});
export type BrowserHostPackage = z.infer<typeof browserHostPackageSchema>;

export const browserHostBrowserArtifactSchema = z.strictObject({
  platform: browserHostPlatformSchema,
  arch: browserHostArchSchema,
  version: browserHostVersionSchema,
  url: browserHostArtifactUrlSchema,
  sha256: browserHostSha256Schema,
});
export type BrowserHostBrowserArtifact = z.infer<typeof browserHostBrowserArtifactSchema>;

export const browserHostInstallManifestSchema = z
  .strictObject({
    protocolVersion: z.number().int().min(1),
    hostPackage: browserHostPackageSchema,
    browsers: z.array(browserHostBrowserArtifactSchema).min(1).max(6),
  })
  .superRefine((manifest, ctx) => {
    const seen = new Set<string>();
    manifest.browsers.forEach((artifact, index) => {
      const key = `${artifact.platform}:${artifact.arch}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["browsers", index],
          message: "Duplicate browser artifact target.",
        });
      }
      seen.add(key);
    });
  });
export type BrowserHostInstallManifest = z.infer<typeof browserHostInstallManifestSchema>;

export const BROWSER_HOST_CAPABILITY_STATES = [
  "ready",
  "missing",
  "installing",
  "unavailable",
] as const;
export type BrowserHostCapabilityState = (typeof BROWSER_HOST_CAPABILITY_STATES)[number];

export const BROWSER_HOST_CAPABILITY_REASONS = [
  "not_installed",
  "install_in_progress",
  "install_failed",
  "unsupported_platform",
  "unsupported_arch",
  "missing_libraries",
  "sandbox_unavailable",
  "checksum_mismatch",
  "protocol_mismatch",
  "version_mismatch",
  "start_failed",
  "crashed",
  "unhealthy",
] as const;
const browserHostCapabilityReasonSchema = z.enum(BROWSER_HOST_CAPABILITY_REASONS);
export type BrowserHostCapabilityReason = (typeof BROWSER_HOST_CAPABILITY_REASONS)[number];

const STATE_REASONS: Record<
  Exclude<BrowserHostCapabilityState, "ready">,
  ReadonlySet<BrowserHostCapabilityReason>
> = {
  missing: new Set(["not_installed", "unsupported_platform", "unsupported_arch"]),
  installing: new Set(["install_in_progress"]),
  unavailable: new Set([
    "install_failed",
    "missing_libraries",
    "sandbox_unavailable",
    "checksum_mismatch",
    "protocol_mismatch",
    "version_mismatch",
    "start_failed",
    "crashed",
    "unhealthy",
  ]),
};

export const BROWSER_HOST_CAPABILITY_MESSAGE_MAX_LENGTH = 500;
export const browserHostCapabilityMessageSchema = z
  .string()
  .trim()
  .min(1)
  .max(BROWSER_HOST_CAPABILITY_MESSAGE_MAX_LENGTH);

export const browserHostCapabilitySchema = z
  .strictObject({
    state: z.enum(BROWSER_HOST_CAPABILITY_STATES),
    reason: browserHostCapabilityReasonSchema.nullable(),
    message: browserHostCapabilityMessageSchema.nullable(),
  })
  .superRefine((capability, ctx) => {
    if (capability.state === "ready") {
      if (capability.reason !== null || capability.message !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["reason"],
          message: "Ready capability cannot carry a reason or message.",
        });
      }
      return;
    }
    if (capability.reason === null || !STATE_REASONS[capability.state].has(capability.reason)) {
      ctx.addIssue({
        code: "custom",
        path: ["reason"],
        message: `Reason is not valid for capability state ${capability.state}.`,
      });
    }
    if (capability.message === null) {
      ctx.addIssue({
        code: "custom",
        path: ["message"],
        message: "Non-ready capability must describe its state.",
      });
    }
  });
export type BrowserHostCapability = z.infer<typeof browserHostCapabilitySchema>;

export const browserHostHelloSchema = z.strictObject({
  protocolVersion: z.number().int().min(1),
  environmentId: environmentIdSchema,
  hostVersion: browserHostVersionSchema,
  browserVersion: browserHostVersionSchema,
  platform: browserHostPlatformSchema,
  arch: browserHostArchSchema,
  serverEpoch: browserServerEpochSchema.optional(),
  supportedOperations: z
    .array(browserAutomationOperationSchema)
    .max(BROWSER_AUTOMATION_SERVER_OPERATIONS.length)
    .refine(
      (operations) => new Set(operations).size === operations.length,
      "Supported operations must be unique.",
    ),
});
export type BrowserHostHello = z.infer<typeof browserHostHelloSchema>;

export const browserHostSetupSchema = z.strictObject({
  need: z.enum(["sandbox", "libraries"]),
  command: z.string(),
});
export type BrowserHostSetup = z.infer<typeof browserHostSetupSchema>;

export const BROWSER_HOST_SETUP_CLOSE_CODE = 4503;
export const BROWSER_HOST_UNAVAILABLE_CLOSE_CODE = 4500;

export const BROWSER_HOST_SETUP_COMMAND = "sprout-worker browser setup";

export const BROWSER_HOST_CONTROL_MAX_COMMANDS = 8;
export const BROWSER_HOST_CONTROL_MAX_RESULTS = 16;
export const BROWSER_HOST_CONTROL_MAX_WAIT_MS = 10_000;

export const browserHostControlResultErrorSchema = z.strictObject({
  tag: z.string().trim().min(1).max(200),
  message: z.string().max(2_000),
  detail: z.unknown().optional(),
  setup: browserHostSetupSchema.optional(),
});
export type BrowserHostControlResultError = z.infer<typeof browserHostControlResultErrorSchema>;

export const browserHostControlResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    requestId: z.string().trim().min(1).max(200),
    ok: z.literal(true),
    result: z.unknown(),
  }),
  z.strictObject({
    requestId: z.string().trim().min(1).max(200),
    ok: z.literal(false),
    error: browserHostControlResultErrorSchema,
  }),
]);
export type BrowserHostControlResult = z.infer<typeof browserHostControlResultSchema>;

export const browserHostControlCommandSchema = browserAutomationRequestSchema;
export type BrowserHostControlCommand = z.infer<typeof browserHostControlCommandSchema>;

export const browserHostControlResponseSchema = browserAutomationResponseSchema;
