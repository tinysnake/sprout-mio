import { z } from "zod";
import { environmentIdSchema } from "./environment";
import { appIdPattern, appIdRefPattern, ID_PREFIXES } from "./ids";
import type { AppId } from "./ids";

export const BROWSER_URL_MAX_LENGTH = 2_048;
export const browserUrlSchema = z.string().trim().min(1).max(BROWSER_URL_MAX_LENGTH);
export type BrowserUrl = z.infer<typeof browserUrlSchema>;

export const BROWSER_TITLE_MAX_LENGTH = 512;
export const browserTitleSchema = z.string().max(BROWSER_TITLE_MAX_LENGTH);

export function truncateBrowserTitle(title: string): string {
  const cut = title.slice(0, BROWSER_TITLE_MAX_LENGTH).replace(/[\uD800-\uDBFF]$/u, "");
  // Regional indicators pair from the start of a run, so an odd run before the cut splits a flag.
  const indicators = /\p{RI}+$/u.exec(cut)?.[0].length ?? 0;
  return indicators % 4 === 2 && /^\p{RI}/u.test(title.slice(cut.length)) ? cut.slice(0, -2) : cut;
}

export const BROWSER_PROFILE_NAME_MAX_LENGTH = 48;
export const BROWSER_PROFILE_MAX_COUNT = 24;

/** Control characters could collide with client cache-key delimiters and select another partition. */
export const browserProfileIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[^\p{Cc}]+$/u);
export type BrowserProfileId = z.infer<typeof browserProfileIdSchema>;

export const browserProfileNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(BROWSER_PROFILE_NAME_MAX_LENGTH);

export const browserProfileKindSchema = z.enum(["persistent", "incognito"]);
export type BrowserProfileKind = z.infer<typeof browserProfileKindSchema>;

export const browserProfileSchema = z.strictObject({
  id: browserProfileIdSchema,
  name: browserProfileNameSchema,
  kind: browserProfileKindSchema,
});
export type BrowserProfile = z.infer<typeof browserProfileSchema>;

export const DEFAULT_BROWSER_PROFILE_ID: BrowserProfileId = "default";
export const INCOGNITO_BROWSER_PROFILE_ID: BrowserProfileId = "incognito";

export const BUILT_IN_BROWSER_PROFILES: ReadonlyArray<BrowserProfile> = [
  { id: DEFAULT_BROWSER_PROFILE_ID, name: "Default", kind: "persistent" },
  { id: INCOGNITO_BROWSER_PROFILE_ID, name: "Incognito", kind: "incognito" },
];

export function isBuiltInBrowserProfileId(id: string): boolean {
  return BUILT_IN_BROWSER_PROFILES.some((profile) => profile.id === id);
}

/** Deduplicates ids sharing a partition; only the built-in incognito id is actually ephemeral. */
export function resolveBrowserProfiles(
  userProfiles: ReadonlyArray<BrowserProfile>,
): ReadonlyArray<BrowserProfile> {
  const seen = new Set(BUILT_IN_BROWSER_PROFILES.map((profile) => profile.id));
  const resolved = [...BUILT_IN_BROWSER_PROFILES];
  for (const profile of userProfiles) {
    if (seen.has(profile.id)) continue;
    seen.add(profile.id);
    resolved.push(profile.kind === "persistent" ? profile : { ...profile, kind: "persistent" });
  }
  return resolved;
}

export function findBrowserProfile(
  profiles: ReadonlyArray<BrowserProfile>,
  id: string | undefined,
): BrowserProfile | undefined {
  return id === undefined ? undefined : profiles.find((profile) => profile.id === id);
}

export const browserTabIdSchema = z.string().regex(appIdPattern(ID_PREFIXES.browserTab));
export type BrowserTabId = AppId<typeof ID_PREFIXES.browserTab>;

export const browserChatIdSchema = z
  .string()
  .regex(appIdRefPattern(ID_PREFIXES.chat, ID_PREFIXES.collab));
export type BrowserChatId = z.infer<typeof browserChatIdSchema>;

export const browserAgentSessionIdSchema = z.string().trim().min(1).max(128);
export type BrowserAgentSessionId = z.infer<typeof browserAgentSessionIdSchema>;

export const browserServerEpochSchema = z.string().trim().min(1).max(128);
export type BrowserServerEpoch = z.infer<typeof browserServerEpochSchema>;

export const browserGenerationSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export type BrowserGeneration = z.infer<typeof browserGenerationSchema>;

export const BROWSER_VIEWPORT_MIN_DIMENSION = 240;
export const BROWSER_VIEWPORT_MAX_DIMENSION = 3840;
export const BROWSER_VIEWPORT_MAX_AREA = 3840 * 2160;

export const browserViewportDimensionSchema = z
  .number()
  .int()
  .min(BROWSER_VIEWPORT_MIN_DIMENSION)
  .max(BROWSER_VIEWPORT_MAX_DIMENSION);

const viewportAreaMessage = `Viewport area must not exceed ${BROWSER_VIEWPORT_MAX_AREA} pixels.`;

export const browserViewportSizeSchema = z
  .strictObject({
    width: browserViewportDimensionSchema,
    height: browserViewportDimensionSchema,
  })
  .refine((value) => value.width * value.height <= BROWSER_VIEWPORT_MAX_AREA, viewportAreaMessage);
export type BrowserViewportSize = z.infer<typeof browserViewportSizeSchema>;

/** Fill mode can measure below selectable minimum sizes; validate measurements separately. */
export const browserRenderedViewportSizeSchema = z.strictObject({
  width: z.number().int().min(1),
  height: z.number().int().min(1),
});
export type BrowserRenderedViewportSize = z.infer<typeof browserRenderedViewportSizeSchema>;

export const BROWSER_VIEWPORT_PRESET_IDS = [
  "iphone-se",
  "iphone-xr",
  "iphone-12-pro",
  "iphone-14-pro-max",
  "pixel-7",
  "samsung-galaxy-s8-plus",
  "samsung-galaxy-s20-ultra",
  "ipad-mini",
  "ipad-air",
  "ipad-pro",
  "surface-pro-7",
  "surface-duo",
  "galaxy-z-fold-5",
  "asus-zenbook-fold",
  "samsung-galaxy-a51-71",
  "nest-hub",
  "nest-hub-max",
] as const;

export const browserViewportPresetIdSchema = z.enum(BROWSER_VIEWPORT_PRESET_IDS);
export type BrowserViewportPresetId = z.infer<typeof browserViewportPresetIdSchema>;

const browserViewportFreeformSchema = z
  .strictObject({
    _tag: z.literal("freeform"),
    width: browserViewportDimensionSchema,
    height: browserViewportDimensionSchema,
  })
  .refine((value) => value.width * value.height <= BROWSER_VIEWPORT_MAX_AREA, viewportAreaMessage);

const browserViewportPresetSchema = z
  .strictObject({
    _tag: z.literal("preset"),
    width: browserViewportDimensionSchema,
    height: browserViewportDimensionSchema,
    presetId: browserViewportPresetIdSchema,
  })
  .refine((value) => value.width * value.height <= BROWSER_VIEWPORT_MAX_AREA, viewportAreaMessage);

export const browserViewportSettingSchema = z.discriminatedUnion("_tag", [
  z.strictObject({ _tag: z.literal("fill") }),
  browserViewportFreeformSchema,
  browserViewportPresetSchema,
]);
export type BrowserViewportSetting = z.infer<typeof browserViewportSettingSchema>;

export const FILL_BROWSER_VIEWPORT = {
  _tag: "fill",
} as const satisfies BrowserViewportSetting;

export const BROWSER_ZOOM_LEVELS = [
  0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0, 4.0, 5.0,
] as const;
export type BrowserZoomFactor = (typeof BROWSER_ZOOM_LEVELS)[number];
export const browserZoomFactorSchema = z.custom<BrowserZoomFactor>(
  (value) =>
    typeof value === "number" && (BROWSER_ZOOM_LEVELS as readonly number[]).includes(value),
  "Invalid browser zoom factor.",
);

export const DEFAULT_BROWSER_ZOOM_FACTOR: BrowserZoomFactor = 1.0;

export const browserAppearancePreferenceSchema = z.enum(["system", "light", "dark"]);
export type BrowserAppearancePreference = z.infer<typeof browserAppearancePreferenceSchema>;
export const browserColorSchemeSchema = browserAppearancePreferenceSchema;

export const DEFAULT_BROWSER_APPEARANCE: BrowserAppearancePreference = "system";

export const BROWSER_SEARCH_ENGINES = [
  "duckduckgo",
  "google",
  "bing",
  "brave",
  "kagi",
  "ecosia",
  "custom",
] as const;
export type BrowserSearchEngine = (typeof BROWSER_SEARCH_ENGINES)[number];
export const browserSearchEngineSchema = z.enum(BROWSER_SEARCH_ENGINES);
export const DEFAULT_BROWSER_SEARCH_ENGINE: BrowserSearchEngine = "duckduckgo";
export const BROWSER_CUSTOM_SEARCH_URL_MAX_LENGTH = 2_048;
export const browserCustomSearchUrlSchema = z.string().max(BROWSER_CUSTOM_SEARCH_URL_MAX_LENGTH);

export const browserFileDownloadSchema = z.strictObject({
  id: z.string(),
  fileName: z.string(),
});

export const browserNavStatusSchema = z.discriminatedUnion("_tag", [
  z.strictObject({ _tag: z.literal("Idle") }),
  z.strictObject({
    _tag: z.literal("Loading"),
    url: browserUrlSchema,
    title: browserTitleSchema,
  }),
  z.strictObject({
    _tag: z.literal("Success"),
    url: browserUrlSchema,
    title: browserTitleSchema,
  }),
  z.strictObject({
    _tag: z.literal("LoadFailed"),
    url: browserUrlSchema,
    title: browserTitleSchema,
    code: z.number().int(),
    description: z.string(),
    download: browserFileDownloadSchema.optional(),
  }),
]);
export type BrowserNavStatus = z.infer<typeof browserNavStatusSchema>;

export const browserRuntimeSchema = z.enum(["server"]);
export type BrowserRuntime = z.infer<typeof browserRuntimeSchema>;

const browserTabContextShape = {
  environmentId: environmentIdSchema,
  chatId: browserChatIdSchema,
  tabId: browserTabIdSchema,
  agentSessionId: browserAgentSessionIdSchema.nullable(),
  generation: browserGenerationSchema,
  serverEpoch: browserServerEpochSchema,
};

export const browserSessionSnapshotSchema = z.strictObject({
  ...browserTabContextShape,
  navStatus: browserNavStatusSchema,
  canGoBack: z.boolean(),
  canGoForward: z.boolean(),
  viewport: browserViewportSettingSchema.optional(),
  colorScheme: browserAppearancePreferenceSchema.optional(),
  zoomFactor: browserZoomFactorSchema.optional(),
  profileId: browserProfileIdSchema.optional(),
  isolationKey: z.string().trim().min(1).max(256).optional(),
  runtime: browserRuntimeSchema.optional(),
  headless: z.boolean().optional(),
  automationOwner: z.string().optional(),
  reveal: z.boolean().optional(),
  revealRequest: z.strictObject({ id: z.string(), force: z.boolean() }).optional(),
  /** The tab whose page opened this one as a popup; clients return to it when the popup closes. */
  openerTabId: browserTabIdSchema.optional(),
  updatedAt: z.string(),
});
export type BrowserSessionSnapshot = z.infer<typeof browserSessionSnapshotSchema>;

export const browserOpenInputSchema = z.strictObject({
  environmentId: environmentIdSchema,
  chatId: browserChatIdSchema,
  agentSessionId: browserAgentSessionIdSchema.nullable(),
  serverEpoch: browserServerEpochSchema,
  url: browserUrlSchema.optional(),
  viewport: browserViewportSettingSchema.optional(),
  profileId: browserProfileIdSchema.optional(),
  runtime: browserRuntimeSchema.optional(),
  colorScheme: browserAppearancePreferenceSchema.optional(),
  zoomFactor: browserZoomFactorSchema.optional(),
  reveal: z.boolean().optional(),
});
export type BrowserOpenInput = z.infer<typeof browserOpenInputSchema>;

export const browserReportStatusInputSchema = z.strictObject({
  ...browserTabContextShape,
  navStatus: browserNavStatusSchema,
  canGoBack: z.boolean(),
  canGoForward: z.boolean(),
});
export type BrowserReportStatusInput = z.infer<typeof browserReportStatusInputSchema>;

export const browserResizeInputSchema = z.strictObject({
  ...browserTabContextShape,
  viewport: browserViewportSettingSchema,
});
export type BrowserResizeInput = z.infer<typeof browserResizeInputSchema>;

/** Requires no tab control, unlike page input. */
export const browserAdjustInputSchema = z.strictObject({
  ...browserTabContextShape,
  colorScheme: browserAppearancePreferenceSchema.optional(),
  zoomFactor: browserZoomFactorSchema.optional(),
  hardReload: z.boolean().optional(),
  clear: z.enum(["cookies", "cache"]).optional(),
});
export type BrowserAdjustInput = z.infer<typeof browserAdjustInputSchema>;

export const browserCloseInputSchema = z.strictObject({
  environmentId: environmentIdSchema,
  chatId: browserChatIdSchema,
  tabId: browserTabIdSchema.optional(),
  agentSessionId: browserAgentSessionIdSchema.nullable(),
  generation: browserGenerationSchema,
  serverEpoch: browserServerEpochSchema,
});
export type BrowserCloseInput = z.infer<typeof browserCloseInputSchema>;

export const BROWSER_RECORDING_FRAME_RATES = [30, 60] as const;
export const browserRecordingFrameRateSchema = z.union([z.literal(30), z.literal(60)]);
export type BrowserRecordingFrameRate = z.infer<typeof browserRecordingFrameRateSchema>;
export const DEFAULT_BROWSER_RECORDING_FRAME_RATE: BrowserRecordingFrameRate = 30;

export const browserReportProfilesInputSchema = z.strictObject({
  environmentId: environmentIdSchema,
  profiles: z.array(browserProfileSchema).max(BROWSER_PROFILE_MAX_COUNT),
  defaultProfileId: browserProfileIdSchema,
  recordingFrameRate: browserRecordingFrameRateSchema.optional(),
});
export type BrowserReportProfilesInput = z.infer<typeof browserReportProfilesInputSchema>;

export const browserClearProfileInputSchema = z.strictObject({
  environmentId: environmentIdSchema,
  profileId: browserProfileIdSchema,
});
export type BrowserClearProfileInput = z.infer<typeof browserClearProfileInputSchema>;

export const browserListInputSchema = z.strictObject({
  environmentId: environmentIdSchema,
  chatId: browserChatIdSchema,
});
export type BrowserListInput = z.infer<typeof browserListInputSchema>;

export const browserListResultSchema = z.strictObject({
  environmentId: environmentIdSchema,
  chatId: browserChatIdSchema,
  sessions: z.array(browserSessionSnapshotSchema),
  /** Identifies the current server process so revision resets are safe. */
  serverEpoch: browserServerEpochSchema,
  revision: z.number().int().min(0),
});
export type BrowserListResult = z.infer<typeof browserListResultSchema>;

const browserEventBaseShape = {
  environmentId: environmentIdSchema,
  chatId: browserChatIdSchema,
  tabId: browserTabIdSchema,
  agentSessionId: browserAgentSessionIdSchema.nullable(),
  generation: browserGenerationSchema,
  createdAt: z.string(),
  serverEpoch: browserServerEpochSchema,
  /** Monotonic server state revision shared with BrowserListResult. */
  revision: z.number().int().min(1),
};

export const browserEventSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...browserEventBaseShape,
    type: z.literal("opened"),
    snapshot: browserSessionSnapshotSchema,
  }),
  z.strictObject({
    ...browserEventBaseShape,
    type: z.literal("navigated"),
    snapshot: browserSessionSnapshotSchema,
  }),
  z.strictObject({
    ...browserEventBaseShape,
    type: z.literal("resized"),
    snapshot: browserSessionSnapshotSchema,
    request: z
      .strictObject({
        hardReload: z.boolean().optional(),
        clear: z.enum(["cookies", "cache"]).optional(),
      })
      .optional(),
  }),
  z.strictObject({
    ...browserEventBaseShape,
    type: z.literal("failed"),
    url: browserUrlSchema,
    title: browserTitleSchema,
    code: z.number().int(),
    description: z.string(),
    download: browserFileDownloadSchema.optional(),
    canGoBack: z.boolean().optional(),
    canGoForward: z.boolean().optional(),
  }),
  z.strictObject({
    ...browserEventBaseShape,
    type: z.literal("closed"),
  }),
]);
export type BrowserEvent = z.infer<typeof browserEventSchema>;

export const browserUrlResolutionSchema = z.strictObject({
  requestedUrl: z.string(),
  resolvedUrl: z.string(),
  resolutionKind: z.enum(["direct", "direct-private-network"]),
  environmentId: environmentIdSchema,
});
export type BrowserUrlResolution = z.infer<typeof browserUrlResolutionSchema>;

export const browserSessionLookupErrorSchema = z.strictObject({
  _tag: z.literal("BrowserSessionLookupError"),
  environmentId: environmentIdSchema.optional(),
  chatId: z.string(),
  tabId: z.string(),
});
export type BrowserSessionLookupError = z.infer<typeof browserSessionLookupErrorSchema>;

export const browserInvalidUrlErrorSchema = z.strictObject({
  _tag: z.literal("BrowserInvalidUrlError"),
  inputLength: z.number(),
  reason: z.enum(["empty", "parse", "unsupported-protocol", "unexpected"]),
  protocol: z.string().optional(),
  cause: z.unknown(),
});
export type BrowserInvalidUrlError = z.infer<typeof browserInvalidUrlErrorSchema>;

export const browserControlRequiredErrorSchema = z.strictObject({
  _tag: z.literal("BrowserControlRequiredError"),
  tabId: z.string(),
});
export type BrowserControlRequiredError = z.infer<typeof browserControlRequiredErrorSchema>;

export const browserClearProfileErrorSchema = z.strictObject({
  _tag: z.literal("BrowserClearProfileError"),
  profileId: z.string(),
  cause: z.unknown(),
});
export type BrowserClearProfileError = z.infer<typeof browserClearProfileErrorSchema>;

export const browserErrorSchema = z.union([
  browserSessionLookupErrorSchema,
  browserInvalidUrlErrorSchema,
  browserControlRequiredErrorSchema,
]);
export type BrowserError = z.infer<typeof browserErrorSchema>;
