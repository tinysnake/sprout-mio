import { z } from "zod";
import {
  BROWSER_VIEWPORT_MAX_AREA,
  browserAgentSessionIdSchema,
  browserAppearancePreferenceSchema,
  browserChatIdSchema,
  browserGenerationSchema,
  browserProfileIdSchema,
  browserRenderedViewportSizeSchema,
  browserServerEpochSchema,
  browserTabIdSchema,
  browserUrlSchema,
  browserViewportDimensionSchema,
  browserViewportPresetIdSchema,
  browserViewportSettingSchema,
} from "./browser";
import { environmentIdSchema } from "./ids";

const trimmedNonEmptyString = z.string().trim().min(1);
const BoundedUrl = browserUrlSchema;
const optionalTimeoutMsSchema = z
  .number()
  .int()
  .min(1)
  .max(60_000)
  .optional()
  .describe("Default 15000.");
const locatorSchema = trimmedNonEmptyString;
const legacySelectorSchema = trimmedNonEmptyString;
const nonBlankStringSchema = z
  .string()
  .refine((value) => value.trim().length > 0, "a non-blank string");
const finiteNumberSchema = z.number();

export const BROWSER_AUTOMATION_V1_OPERATIONS = [
  "status",
  "open",
  "navigate",
  "snapshot",
  "click",
  "type",
  "press",
  "scroll",
  "evaluate",
  "waitFor",
  "recordingStart",
  "recordingStop",
] as const;

const BROWSER_AUTOMATION_OPERATIONS = [
  ...BROWSER_AUTOMATION_V1_OPERATIONS,
  "resize",
  "setColorScheme",
] as const;

export const BROWSER_AUTOMATION_SERVER_OPERATIONS = [
  ...BROWSER_AUTOMATION_OPERATIONS,
  "dialog",
  "close",
  "upload",
  "hover",
  "select",
  "drag",
] as const;

export const browserAutomationOperationSchema = z.enum(BROWSER_AUTOMATION_SERVER_OPERATIONS);
export type BrowserAutomationOperation = z.infer<typeof browserAutomationOperationSchema>;

const browserAutomationTabTargetFields = {
  tabId: browserTabIdSchema.optional(),
};

export const browserAutomationTabTargetInputSchema = z.strictObject(
  browserAutomationTabTargetFields,
);
export type BrowserAutomationTabTargetInput = z.infer<typeof browserAutomationTabTargetInputSchema>;

export const browserAutomationTabOwnerSchema = z.enum(["agent", "human", "unclaimed"]);
export type BrowserAutomationTabOwner = z.infer<typeof browserAutomationTabOwnerSchema>;

export const browserAutomationProfileSchema = z.strictObject({
  id: browserProfileIdSchema,
  name: z.string(),
  incognito: z.boolean().optional(),
});
export type BrowserAutomationProfile = z.infer<typeof browserAutomationProfileSchema>;

/** Why the tab shows the browser's error page instead of the page it tried to load. */
export const browserAutomationLoadErrorSchema = z.strictObject({
  url: z.string(),
  code: z.number().int(),
  description: z.string(),
});
export type BrowserAutomationLoadError = z.infer<typeof browserAutomationLoadErrorSchema>;

export const browserAutomationStatusSchema = z.strictObject({
  environmentId: environmentIdSchema,
  chatId: browserChatIdSchema,
  agentSessionId: browserAgentSessionIdSchema.nullable(),
  serverEpoch: browserServerEpochSchema,
  available: z.boolean(),
  visible: z
    .boolean()
    .describe(
      "True while a client shows this tab: a streamed live view, or the desktop app's own browser panel.",
    ),
  /** Set when `visible` is false for an open tab, so an agent can tell the user where to find it. */
  notVisibleReason: z.string().optional(),
  /** Set when the environment browser could not take the tab, so it lacks the user's profile. */
  profileWarning: z.string().optional(),
  tabId: browserTabIdSchema.nullable(),
  url: z.string().nullable(),
  title: z.string().nullable(),
  loading: z.boolean(),
  loadError: browserAutomationLoadErrorSchema.optional(),
  control: z
    .strictObject({
      owner: browserAutomationTabOwnerSchema,
      ownedByCaller: z.boolean(),
      generation: z.number(),
    })
    .optional(),
  dialog: z
    .strictObject({
      dialogId: z.string().optional(),
      type: z.string(),
      message: z.string(),
      defaultValue: z.string(),
      authChallengeId: z.string().optional(),
    })
    .nullable()
    .optional(),
  viewportSetting: browserViewportSettingSchema.optional(),
  viewport: browserRenderedViewportSizeSchema.optional(),
  colorScheme: browserAppearancePreferenceSchema.optional(),
  recording: z.boolean().optional(),
  fileChooser: z.strictObject({ multiple: z.boolean(), accept: z.string() }).nullable().optional(),
  downloads: z
    .array(
      z.strictObject({
        fileName: z.string(),
        path: z.string(),
        sizeBytes: z.number(),
        url: z.string(),
        completedAt: z.string(),
      }),
    )
    .optional(),
  /** All tabs in this environment are readable; actions require ownedByCaller or an unclaimed tab without human control. */
  tabs: z
    .array(
      z.strictObject({
        tabId: browserTabIdSchema,
        url: z.string().nullable(),
        openerTabId: browserTabIdSchema.optional(),
        owner: browserAutomationTabOwnerSchema.optional(),
        ownedByCaller: z.boolean().optional(),
        visible: z.boolean().optional(),
        profileId: browserProfileIdSchema.optional(),
        agentSessionId: browserAgentSessionIdSchema.nullable().optional(),
        generation: browserGenerationSchema.optional(),
        serverEpoch: browserServerEpochSchema.optional(),
        isolationKey: z.string().trim().min(1).max(256).optional(),
      }),
    )
    .optional(),
  profiles: z.array(browserAutomationProfileSchema).optional(),
  defaultProfileId: browserProfileIdSchema.optional(),
});
export type BrowserAutomationStatus = z.infer<typeof browserAutomationStatusSchema>;

export const browserAutomationDialogInputSchema = z.strictObject({
  ...browserAutomationTabTargetFields,
  dialogId: z.string().optional(),
  accept: z.boolean(),
  promptText: z.string().optional(),
  authChallengeId: z.string().optional(),
});
export type BrowserAutomationDialogInput = z.infer<typeof browserAutomationDialogInputSchema>;

export const browserAutomationOpenInputSchema = z
  .strictObject({
    ...browserAutomationTabTargetFields,
    url: BoundedUrl.optional().describe(
      "First page URL. Absolute http(s) URL, or a bare host (https; http for loopback). Omit to open a blank tab.",
    ),
    open: z
      .boolean()
      .optional()
      .describe("Show the browser to the user. Default true. False for background only."),
    show: z.boolean().optional().describe("Old alias for `open`."),
    reuseExistingTab: z
      .boolean()
      .optional()
      .describe("Reuse `tabId`, or your current tab. Default true. False makes a new tab."),
    profileId: browserProfileIdSchema
      .optional()
      .describe(
        "Profile id or name from browser_status, for a new tab. Default: the user's. A tab keeps its profile.",
      ),
  })
  .refine(
    (input) => !(input.tabId !== undefined && input.reuseExistingTab === false),
    "tabId cannot be combined with reuseExistingTab=false.",
  );
export type BrowserAutomationOpenInput = z.infer<typeof browserAutomationOpenInputSchema>;

export const browserNavigationTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("url"),
    url: BoundedUrl.describe(
      "Website URL. Absolute http(s) URL, or a bare host (https; http for loopback).",
    ),
  }),
  z.strictObject({
    kind: z.literal("environment-port"),
    port: z.number().int().min(1).max(65_535).describe("Dev-server port here."),
    protocol: z.enum(["http", "https"]).optional().describe("Default http."),
    path: z
      .string()
      .optional()
      .describe("Path, query, and fragment, such as /settings?tab=account."),
  }),
]);
export type BrowserNavigationTarget = z.infer<typeof browserNavigationTargetSchema>;

export const browserAutomationNavigateInputSchema = z
  .strictObject({
    ...browserAutomationTabTargetFields,
    url: BoundedUrl.optional().describe(
      "Website URL. Absolute http(s) URL, or a bare host (https; http for loopback). For public pages.",
    ),
    target: browserNavigationTargetSchema.optional(),
    readiness: z
      .enum(["load", "domContentLoaded", "none"])
      .optional()
      .describe("Default 'load'. 'none': return at once."),
    timeoutMs: optionalTimeoutMsSchema,
  })
  .refine(
    (input) => Number(input.url !== undefined) + Number(input.target !== undefined) === 1,
    "Provide exactly one of url or target.",
  );
export type BrowserAutomationNavigateInput = z.infer<typeof browserAutomationNavigateInputSchema>;

function resizeInputIssue(input: {
  mode: "fill" | "freeform" | "preset";
  preset?: string | undefined;
  width?: number | undefined;
  height?: number | undefined;
  orientation?: "portrait" | "landscape" | undefined;
}): string | undefined {
  const hasPreset = input.preset !== undefined;
  const hasWidth = input.width !== undefined;
  const hasHeight = input.height !== undefined;
  if (hasWidth !== hasHeight) return "Custom dimensions require both width and height.";
  if (input.mode === "fill") {
    return !hasPreset && !hasWidth && input.orientation === undefined
      ? undefined
      : "Fill mode does not accept a preset, dimensions, or orientation.";
  }
  if (input.mode === "freeform") {
    if (!hasWidth || !hasHeight || hasPreset || input.orientation !== undefined) {
      return "Freeform mode requires width and height and does not accept a preset or orientation.";
    }
  } else if (!hasPreset || hasWidth || hasHeight) {
    return "Preset mode requires a preset and does not accept custom dimensions.";
  }
  if (
    input.width !== undefined &&
    input.height !== undefined &&
    input.width * input.height > BROWSER_VIEWPORT_MAX_AREA
  ) {
    return `Custom viewport area must not exceed ${BROWSER_VIEWPORT_MAX_AREA} pixels.`;
  }
  return undefined;
}

export const browserAutomationResizeInputSchema = z
  .strictObject({
    ...browserAutomationTabTargetFields,
    mode: z.enum(["fill", "freeform", "preset"]),
    preset: browserViewportPresetIdSchema.optional(),
    width: browserViewportDimensionSchema.optional(),
    height: browserViewportDimensionSchema.optional(),
    orientation: z.enum(["portrait", "landscape"]).optional(),
    timeoutMs: optionalTimeoutMsSchema,
  })
  .superRefine((input, ctx) => {
    const issue = resizeInputIssue(input);
    if (issue) ctx.addIssue({ code: "custom", message: issue });
  });
export type BrowserAutomationResizeInput = z.infer<typeof browserAutomationResizeInputSchema>;

export const browserAutomationResizeResultSchema = z.strictObject({
  tabId: browserTabIdSchema,
  setting: browserViewportSettingSchema,
  viewport: browserRenderedViewportSizeSchema
    .optional()
    .describe("Viewport size after the resize. Omitted when it could not be measured."),
});
export type BrowserAutomationResizeResult = z.infer<typeof browserAutomationResizeResultSchema>;

export const browserAutomationColorSchemeSchema = browserAppearancePreferenceSchema;
export type BrowserAutomationColorScheme = z.infer<typeof browserAutomationColorSchemeSchema>;

export const browserAutomationSetColorSchemeInputSchema = z.strictObject({
  ...browserAutomationTabTargetFields,
  colorScheme: browserAutomationColorSchemeSchema,
});
export type BrowserAutomationSetColorSchemeInput = z.infer<
  typeof browserAutomationSetColorSchemeInputSchema
>;

export const browserAutomationSetColorSchemeResultSchema = z.strictObject({
  tabId: browserTabIdSchema,
  colorScheme: browserAutomationColorSchemeSchema,
});
export type BrowserAutomationSetColorSchemeResult = z.infer<
  typeof browserAutomationSetColorSchemeResultSchema
>;

const pointerTargetFields = {
  ...browserAutomationTabTargetFields,
  selector: legacySelectorSchema.optional(),
  locator: locatorSchema.optional(),
  x: finiteNumberSchema.optional(),
  y: finiteNumberSchema.optional(),
  timeoutMs: optionalTimeoutMsSchema,
};

function singlePointerTargetIssue(input: {
  selector?: string | undefined;
  locator?: string | undefined;
  x?: number | undefined;
  y?: number | undefined;
}): string | undefined {
  const selectorModes = Number(input.selector !== undefined) + Number(input.locator !== undefined);
  const hasX = input.x !== undefined;
  const hasY = input.y !== undefined;
  if (hasX !== hasY) return "Coordinates require both x and y.";
  const coordinateModes = hasX && hasY ? 1 : 0;
  return selectorModes + coordinateModes === 1 ? undefined : "Provide exactly one target.";
}

export const browserAutomationClickInputSchema = z
  .strictObject({
    ...pointerTargetFields,
    button: z
      .enum(["left", "right", "middle"])
      .optional()
      .describe("Button. Default left. Right opens the menu."),
    clickCount: z
      .number()
      .int()
      .min(1)
      .max(3)
      .optional()
      .describe("1 click, 2 double, 3 triple. Default 1."),
  })
  .superRefine((input, ctx) => {
    const issue = singlePointerTargetIssue(input);
    if (issue) ctx.addIssue({ code: "custom", message: issue });
  });
export type BrowserAutomationClickInput = z.infer<typeof browserAutomationClickInputSchema>;

export const browserAutomationHoverInputSchema = z
  .strictObject(pointerTargetFields)
  .superRefine((input, ctx) => {
    const issue = singlePointerTargetIssue(input);
    if (issue) ctx.addIssue({ code: "custom", message: issue });
  });
export type BrowserAutomationHoverInput = z.infer<typeof browserAutomationHoverInputSchema>;

export const browserAutomationSelectInputSchema = z
  .strictObject({
    ...browserAutomationTabTargetFields,
    selector: legacySelectorSchema.optional(),
    locator: locatorSchema.optional(),
    values: z.array(z.string()).max(100).describe("Empty clears it."),
    timeoutMs: optionalTimeoutMsSchema,
  })
  .refine(
    (input) => Number(input.selector !== undefined) + Number(input.locator !== undefined) === 1,
    "Provide exactly one of selector or locator.",
  );
export type BrowserAutomationSelectInput = z.infer<typeof browserAutomationSelectInputSchema>;

export const browserAutomationSelectResultSchema = z.strictObject({
  selected: z.array(z.string()).describe("The values of the options now selected."),
});
export type BrowserAutomationSelectResult = z.infer<typeof browserAutomationSelectResultSchema>;

export const browserAutomationDragInputSchema = z.strictObject({
  ...browserAutomationTabTargetFields,
  source: locatorSchema,
  target: locatorSchema,
  timeoutMs: optionalTimeoutMsSchema,
});
export type BrowserAutomationDragInput = z.infer<typeof browserAutomationDragInputSchema>;

export const BROWSER_UPLOAD_MAX_FILES = 20;
export const BROWSER_UPLOAD_MAX_BASE64_LENGTH = 11_000_000;

export const browserAutomationUploadFileSchema = z.strictObject({
  name: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1).max(255).optional(),
  dataBase64: z.base64().min(1).max(BROWSER_UPLOAD_MAX_BASE64_LENGTH),
});
export type BrowserAutomationUploadFile = z.infer<typeof browserAutomationUploadFileSchema>;

export const browserAutomationUploadInputSchema = z
  .strictObject({
    ...browserAutomationTabTargetFields,
    paths: z.array(z.string().min(1)).max(BROWSER_UPLOAD_MAX_FILES).optional(),
    files: z.array(browserAutomationUploadFileSchema).max(BROWSER_UPLOAD_MAX_FILES).optional(),
    selector: legacySelectorSchema.optional(),
    locator: locatorSchema
      .optional()
      .describe("Set files on this <input type=file> instead of the open picker."),
    timeoutMs: optionalTimeoutMsSchema,
  })
  .refine(
    (input) => !(input.selector !== undefined && input.locator !== undefined),
    "Provide at most one of selector or locator.",
  )
  .superRefine((input, ctx) => {
    if ((input.paths === undefined) === (input.files === undefined)) {
      ctx.addIssue({ code: "custom", message: "Provide exactly one of paths or files." });
    }
    if (input.files !== undefined) {
      const total = input.files.reduce((sum, file) => sum + file.dataBase64.length, 0);
      if (total > BROWSER_UPLOAD_MAX_BASE64_LENGTH) {
        ctx.addIssue({
          code: "custom",
          message: "Files are too large to upload in one operation.",
        });
      }
    }
  });
export type BrowserAutomationUploadInput = z.infer<typeof browserAutomationUploadInputSchema>;

export const browserAutomationTypeInputSchema = z
  .strictObject({
    ...browserAutomationTabTargetFields,
    text: z.string(),
    selector: legacySelectorSchema.optional(),
    locator: locatorSchema.optional(),
    clear: z.boolean().optional().describe("Clear the input first. Default false."),
    timeoutMs: optionalTimeoutMsSchema,
  })
  .refine(
    (input) => !(input.selector !== undefined && input.locator !== undefined),
    "Provide at most one of selector or locator.",
  );
export type BrowserAutomationTypeInput = z.infer<typeof browserAutomationTypeInputSchema>;

export const browserAutomationPressInputSchema = z.strictObject({
  ...browserAutomationTabTargetFields,
  key: z.union([z.literal(" "), z.string().trim().min(1)]),
  modifiers: z.array(z.enum(["Alt", "Control", "Meta", "Shift"])).optional(),
});
export type BrowserAutomationPressInput = z.infer<typeof browserAutomationPressInputSchema>;

export const browserAutomationScrollInputSchema = z
  .strictObject({
    ...browserAutomationTabTargetFields,
    deltaX: finiteNumberSchema.optional(),
    deltaY: finiteNumberSchema.optional(),
    selector: legacySelectorSchema.optional(),
    locator: locatorSchema.optional(),
  })
  .superRefine((input, ctx) => {
    if (input.selector !== undefined && input.locator !== undefined) {
      ctx.addIssue({ code: "custom", message: "Provide at most one of selector or locator." });
      return;
    }
    if (input.deltaX === undefined && input.deltaY === undefined) {
      ctx.addIssue({ code: "custom", message: "Provide deltaX or deltaY." });
    }
  });
export type BrowserAutomationScrollInput = z.infer<typeof browserAutomationScrollInputSchema>;

/** Strict input for each `browser_act` action. */
export const browserAutomationActInputSchemas = {
  click: browserAutomationClickInputSchema,
  type: browserAutomationTypeInputSchema,
  hover: browserAutomationHoverInputSchema,
  select: browserAutomationSelectInputSchema,
  drag: browserAutomationDragInputSchema,
  upload: browserAutomationUploadInputSchema,
  press: browserAutomationPressInputSchema,
  scroll: browserAutomationScrollInputSchema,
} as const;
export type BrowserAutomationAction = keyof typeof browserAutomationActInputSchemas;

/** One flat shape for every page action. The server decodes it with the action's strict input. */
export const browserAutomationActInputSchema = z.strictObject({
  action: z.enum(["click", "type", "hover", "select", "drag", "upload", "press", "scroll"]),
  ...browserAutomationTabTargetFields,
  locator: locatorSchema.optional(),
  selector: legacySelectorSchema.optional(),
  x: finiteNumberSchema.optional(),
  y: finiteNumberSchema.optional(),
  button: z.enum(["left", "right", "middle"]).optional(),
  clickCount: z.number().int().optional(),
  text: z.string().optional(),
  clear: z.boolean().optional(),
  values: z.array(z.string()).optional(),
  source: locatorSchema.optional(),
  target: locatorSchema.optional(),
  paths: z.array(z.string()).optional(),
  key: z.string().optional(),
  modifiers: browserAutomationPressInputSchema.shape.modifiers,
  deltaX: finiteNumberSchema.optional(),
  deltaY: finiteNumberSchema.optional(),
  timeoutMs: z.number().int().optional(),
});
export type BrowserAutomationActInput = z.infer<typeof browserAutomationActInputSchema>;

export const browserAutomationEvaluateInputSchema = z.strictObject({
  ...browserAutomationTabTargetFields,
  expression: z.string().trim().min(1).max(64_000),
  awaitPromise: z.boolean().optional().describe("Default true."),
});
export type BrowserAutomationEvaluateInput = z.infer<typeof browserAutomationEvaluateInputSchema>;

export const browserAutomationWaitForInputSchema = z
  .strictObject({
    ...browserAutomationTabTargetFields,
    selector: legacySelectorSchema.optional(),
    locator: locatorSchema.optional(),
    text: nonBlankStringSchema.optional().describe("Case counts."),
    urlIncludes: trimmedNonEmptyString.optional(),
    timeoutMs: optionalTimeoutMsSchema,
  })
  .superRefine((input, ctx) => {
    if (input.selector !== undefined && input.locator !== undefined) {
      ctx.addIssue({ code: "custom", message: "Provide at most one of selector or locator." });
      return;
    }
    if (
      input.selector === undefined &&
      input.locator === undefined &&
      input.text === undefined &&
      input.urlIncludes === undefined
    ) {
      ctx.addIssue({ code: "custom", message: "Provide at least one wait condition." });
    }
  });
export type BrowserAutomationWaitForInput = z.infer<typeof browserAutomationWaitForInputSchema>;

export const browserAutomationConsoleEntrySchema = z.strictObject({
  level: z.string(),
  text: z.string(),
  timestamp: z.string(),
  source: z.string().optional(),
});
export type BrowserAutomationConsoleEntry = z.infer<typeof browserAutomationConsoleEntrySchema>;

export const browserAutomationNetworkEntrySchema = z.strictObject({
  url: z.string(),
  method: z.string(),
  status: z.number().nullable(),
  failed: z.boolean(),
  errorText: z.string().optional(),
  timestamp: z.string(),
});
export type BrowserAutomationNetworkEntry = z.infer<typeof browserAutomationNetworkEntrySchema>;

export const browserAutomationActionEventSchema = z.strictObject({
  id: z.string(),
  action: z.string(),
  status: z.enum(["running", "succeeded", "failed", "interrupted"]),
  startedAt: z.string(),
  completedAt: z.string().optional(),
  error: z.string().optional(),
});
export type BrowserAutomationActionEvent = z.infer<typeof browserAutomationActionEventSchema>;

const browserAutomationSnapshotContextFields = {
  environmentId: environmentIdSchema,
  chatId: browserChatIdSchema,
  tabId: browserTabIdSchema,
  agentSessionId: browserAgentSessionIdSchema.nullable(),
  generation: browserGenerationSchema,
  serverEpoch: browserServerEpochSchema,
};

const browserAutomationSnapshotFields = {
  ...browserAutomationSnapshotContextFields,
  url: z.string(),
  title: z.string(),
  loading: z.boolean(),
  loadError: browserAutomationLoadErrorSchema.optional(),
  visibleText: z.string(),
  accessibilityTree: z.unknown(),
  consoleEntries: z.array(browserAutomationConsoleEntrySchema),
  networkEntries: z.array(browserAutomationNetworkEntrySchema),
  actionTimeline: z.array(browserAutomationActionEventSchema),
  screenshot: z.strictObject({
    mimeType: z.literal("image/png"),
    data: z.string(),
    width: z.number().int(),
    height: z.number().int(),
  }),
  /** The capture before `screenshot` was capped for the agent, when requested and larger. */
  fullScreenshot: z
    .strictObject({
      data: z.string(),
      width: z.number().int(),
      height: z.number().int(),
    })
    .optional(),
};

export const browserAutomationSnapshotSchema = z.strictObject(browserAutomationSnapshotFields);
export type BrowserAutomationSnapshot = z.infer<typeof browserAutomationSnapshotSchema>;

export const browserAutomationSnapshotInputSchema = z.strictObject({
  fullScreenshot: z.boolean().optional(),
  pixelsRequired: z.boolean().optional(),
});
export type BrowserAutomationSnapshotInput = z.infer<typeof browserAutomationSnapshotInputSchema>;

export const browserAutomationSnapshotMetadataSchema = z.strictObject({
  ...browserAutomationSnapshotFields,
  screenshot: z.strictObject({
    width: z.number().int(),
    height: z.number().int(),
  }),
});
export type BrowserAutomationSnapshotMetadata = z.infer<
  typeof browserAutomationSnapshotMetadataSchema
>;

export const browserAutomationRecordingStatusSchema = z.strictObject({
  tabId: browserTabIdSchema,
  recording: z.boolean(),
  startedAt: z.string().nullable(),
});
export type BrowserAutomationRecordingStatus = z.infer<
  typeof browserAutomationRecordingStatusSchema
>;

export const BROWSER_RECORDING_STOP_TIMEOUT_MS = 120_000;
export const BROWSER_RECORDING_MAX_BYTES = 50 * 1024 * 1024;

export const browserAutomationRecordingArtifactSchema = z.strictObject({
  id: z.string(),
  tabId: browserTabIdSchema,
  path: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int(),
  createdAt: z.string(),
});
export type BrowserAutomationRecordingArtifact = z.infer<
  typeof browserAutomationRecordingArtifactSchema
>;

export const browserAutomationClientIdSchema = trimmedNonEmptyString.max(128);
export type BrowserAutomationClientId = z.infer<typeof browserAutomationClientIdSchema>;
export const browserAutomationConnectionIdSchema = trimmedNonEmptyString.max(64);
export type BrowserAutomationConnectionId = z.infer<typeof browserAutomationConnectionIdSchema>;

export const browserAutomationHostIdentitySchema = z.strictObject({
  clientId: browserAutomationClientIdSchema,
  environmentId: environmentIdSchema,
});
export type BrowserAutomationHostIdentity = z.infer<typeof browserAutomationHostIdentitySchema>;

export const browserAutomationHostSchema = z.strictObject({
  ...browserAutomationHostIdentitySchema.shape,
  /** Missing means the V1 operation set from before capability negotiation. */
  supportedOperations: z.array(browserAutomationOperationSchema).optional(),
});
export type BrowserAutomationHost = z.infer<typeof browserAutomationHostSchema>;

export const browserAutomationHostFocusSchema = z.strictObject({
  ...browserAutomationHostIdentitySchema.shape,
  connectionId: browserAutomationConnectionIdSchema,
  focused: z.boolean(),
  liveTabs: z
    .array(
      z.strictObject({
        chatId: browserChatIdSchema,
        tabId: browserTabIdSchema,
        visible: z.boolean().optional(),
        agentSessionId: browserAgentSessionIdSchema.nullable().optional(),
        generation: browserGenerationSchema.optional(),
        serverEpoch: browserServerEpochSchema.optional(),
      }),
    )
    .optional(),
});
export type BrowserAutomationHostFocus = z.infer<typeof browserAutomationHostFocusSchema>;

export const browserAutomationRequestSchema = z.strictObject({
  requestId: trimmedNonEmptyString,
  environmentId: environmentIdSchema,
  chatId: browserChatIdSchema,
  tabId: browserTabIdSchema.optional(),
  tabIdExplicit: z.boolean().optional(),
  /** Supplied by the broker from authenticated scope, never from tool input. */
  agentSessionId: browserAgentSessionIdSchema,
  generation: browserGenerationSchema,
  serverEpoch: browserServerEpochSchema,
  operation: browserAutomationOperationSchema,
  input: z.unknown(),
  timeoutMs: z.number().int().min(1),
});
export type BrowserAutomationRequest = z.infer<typeof browserAutomationRequestSchema>;

export const browserAutomationStreamEventSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("connected"),
    connectionId: browserAutomationConnectionIdSchema,
  }),
  z.strictObject({
    type: z.literal("request"),
    connectionId: browserAutomationConnectionIdSchema,
    request: browserAutomationRequestSchema,
  }),
]);
export type BrowserAutomationStreamEvent = z.infer<typeof browserAutomationStreamEventSchema>;

export const browserAutomationResponseSchema = z.strictObject({
  clientId: browserAutomationClientIdSchema,
  connectionId: browserAutomationConnectionIdSchema,
  requestId: trimmedNonEmptyString,
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z
    .strictObject({
      _tag: trimmedNonEmptyString,
      message: z.string(),
      detail: z.unknown().optional(),
    })
    .optional(),
});
export type BrowserAutomationResponse = z.infer<typeof browserAutomationResponseSchema>;

const capabilityErrorFields = {
  environmentId: environmentIdSchema,
  chatId: browserChatIdSchema.optional(),
  agentSessionId: browserAgentSessionIdSchema.optional(),
  generation: browserGenerationSchema.optional(),
  serverEpoch: browserServerEpochSchema.optional(),
};

export const browserAutomationUnavailableErrorSchema = z.strictObject({
  _tag: z.literal("BrowserAutomationUnavailableError"),
  capability: z.literal("browser"),
  ...capabilityErrorFields,
});
export type BrowserAutomationUnavailableError = z.infer<
  typeof browserAutomationUnavailableErrorSchema
>;

const scopeErrorFields = {
  operation: browserAutomationOperationSchema,
  environmentId: environmentIdSchema,
  chatId: browserChatIdSchema,
  agentSessionId: browserAgentSessionIdSchema,
  generation: browserGenerationSchema,
  serverEpoch: browserServerEpochSchema,
};

export const SERVER_BROWSER_AUTOMATION_CLIENT_ID = "server-browser";

const requestErrorFields = {
  ...scopeErrorFields,
  clientId: trimmedNonEmptyString,
  connectionId: browserAutomationConnectionIdSchema,
  requestId: trimmedNonEmptyString,
  tabId: browserTabIdSchema.optional(),
  timeoutMs: z.number().int().min(1),
};

const remoteDetailKindSchema = z.enum(["null", "array", "object", "string", "number", "boolean"]);

const remoteDiagnosticFields = {
  remoteTag: trimmedNonEmptyString,
  remoteMessageLength: z.number().int().min(0),
  remoteDetailKind: remoteDetailKindSchema.optional(),
  cause: z.unknown(),
};

const optionalRemoteDiagnosticFields = {
  remoteTag: trimmedNonEmptyString.optional(),
  remoteMessageLength: z.number().int().min(0).optional(),
  remoteDetailKind: remoteDetailKindSchema.optional(),
  cause: z.unknown().optional(),
};

export const browserAutomationNoAvailableHostErrorSchema = z.strictObject({
  _tag: z.literal("BrowserAutomationNoAvailableHostError"),
  ...scopeErrorFields,
  clientId: trimmedNonEmptyString.optional(),
  connectionId: browserAutomationConnectionIdSchema.optional(),
  requestId: trimmedNonEmptyString.optional(),
  tabId: browserTabIdSchema.optional(),
  timeoutMs: z.number().int().min(1).optional(),
  ...optionalRemoteDiagnosticFields,
});
export type BrowserAutomationNoAvailableHostError = z.infer<
  typeof browserAutomationNoAvailableHostErrorSchema
>;

export const browserAutomationUnsupportedClientErrorSchema = z.strictObject({
  _tag: z.literal("BrowserAutomationUnsupportedClientError"),
  ...requestErrorFields,
  ...remoteDiagnosticFields,
});
export type BrowserAutomationUnsupportedClientError = z.infer<
  typeof browserAutomationUnsupportedClientErrorSchema
>;

export const browserAutomationTabNotFoundErrorSchema = z.strictObject({
  _tag: z.literal("BrowserAutomationTabNotFoundError"),
  ...requestErrorFields,
  ...remoteDiagnosticFields,
});
export type BrowserAutomationTabNotFoundError = z.infer<
  typeof browserAutomationTabNotFoundErrorSchema
>;

export const browserAutomationSnapshotStageSchema = z.enum([
  "metrics",
  "frames",
  "page state",
  "screenshot",
  "accessibility tree",
]);
export type BrowserAutomationSnapshotStage = z.infer<typeof browserAutomationSnapshotStageSchema>;

export const browserAutomationTimeoutDetailSchema = z.strictObject({
  timeoutMs: z.number().int().min(1),
  pendingStages: z.array(browserAutomationSnapshotStageSchema).max(5),
});

export const browserAutomationTimeoutErrorSchema = z.strictObject({
  _tag: z.literal("BrowserAutomationTimeoutError"),
  ...requestErrorFields,
  ...optionalRemoteDiagnosticFields,
  pendingStages: z.array(browserAutomationSnapshotStageSchema).max(5).optional(),
  reason: z.string().optional(),
});
export type BrowserAutomationTimeoutError = z.infer<typeof browserAutomationTimeoutErrorSchema>;

export const BROWSER_AUTOMATION_CONTROL_REASONS = [
  "agentMismatch",
  "unclaimedTab",
  "humanControl",
  "tabRequired",
  "closed",
  "interrupted",
  "dialogPending",
  "tabLimit",
] as const;
export const browserAutomationControlReasonSchema = z.enum(BROWSER_AUTOMATION_CONTROL_REASONS);
export type BrowserAutomationControlReason = z.infer<typeof browserAutomationControlReasonSchema>;

export const browserAutomationControlInterruptedErrorSchema = z.strictObject({
  _tag: z.literal("BrowserAutomationControlInterruptedError"),
  ...requestErrorFields,
  ...remoteDiagnosticFields,
  reason: browserAutomationControlReasonSchema.optional(),
});
export type BrowserAutomationControlInterruptedError = z.infer<
  typeof browserAutomationControlInterruptedErrorSchema
>;

export const browserAutomationExecutionErrorSchema = z.strictObject({
  _tag: z.literal("BrowserAutomationExecutionError"),
  ...requestErrorFields,
  ...remoteDiagnosticFields,
  reason: z.string().optional(),
});
export type BrowserAutomationExecutionError = z.infer<typeof browserAutomationExecutionErrorSchema>;

export const browserAutomationInvalidSelectorErrorSchema = z.strictObject({
  _tag: z.literal("BrowserAutomationInvalidSelectorError"),
  ...requestErrorFields,
  ...remoteDiagnosticFields,
  selectorKind: z.enum(["locator", "selector"]).optional(),
  selectorLength: z.number().int().min(0).optional(),
  staleRef: z.boolean().optional(),
});
export type BrowserAutomationInvalidSelectorError = z.infer<
  typeof browserAutomationInvalidSelectorErrorSchema
>;

export const browserAutomationTargetNotEditableErrorSchema = z.strictObject({
  _tag: z.literal("BrowserAutomationTargetNotEditableError"),
  ...requestErrorFields,
  ...remoteDiagnosticFields,
  selectorKind: z.enum(["focused-element", "locator", "selector"]).optional(),
  selectorLength: z.number().int().min(0).optional(),
});
export type BrowserAutomationTargetNotEditableError = z.infer<
  typeof browserAutomationTargetNotEditableErrorSchema
>;

export const browserAutomationResultTooLargeErrorSchema = z.strictObject({
  _tag: z.literal("BrowserAutomationResultTooLargeError"),
  ...requestErrorFields,
  ...remoteDiagnosticFields,
  maximumBytes: z.number().int().min(1).optional(),
});
export type BrowserAutomationResultTooLargeError = z.infer<
  typeof browserAutomationResultTooLargeErrorSchema
>;

export const browserAutomationClientDisconnectedErrorSchema = z.strictObject({
  _tag: z.literal("BrowserAutomationClientDisconnectedError"),
  ...requestErrorFields,
});
export type BrowserAutomationClientDisconnectedError = z.infer<
  typeof browserAutomationClientDisconnectedErrorSchema
>;

export const browserAutomationRequestQueueClosedErrorSchema = z.strictObject({
  _tag: z.literal("BrowserAutomationRequestQueueClosedError"),
  ...requestErrorFields,
});
export type BrowserAutomationRequestQueueClosedError = z.infer<
  typeof browserAutomationRequestQueueClosedErrorSchema
>;

export const browserAutomationRemoteUnavailableErrorSchema = z.strictObject({
  _tag: z.literal("BrowserAutomationRemoteUnavailableError"),
  ...requestErrorFields,
  ...remoteDiagnosticFields,
});
export type BrowserAutomationRemoteUnavailableError = z.infer<
  typeof browserAutomationRemoteUnavailableErrorSchema
>;

export const browserAutomationMalformedResponseErrorSchema = z.strictObject({
  _tag: z.literal("BrowserAutomationMalformedResponseError"),
  ...requestErrorFields,
});
export type BrowserAutomationMalformedResponseError = z.infer<
  typeof browserAutomationMalformedResponseErrorSchema
>;

const recordingErrorFields = {
  chatId: browserChatIdSchema,
  cause: z.unknown().optional(),
};

export const browserAutomationRecordingTransferErrorSchema = z.strictObject({
  _tag: z.literal("BrowserAutomationRecordingTransferError"),
  ...recordingErrorFields,
});
export type BrowserAutomationRecordingTransferError = z.infer<
  typeof browserAutomationRecordingTransferErrorSchema
>;

export const browserAutomationRecordingTooLargeErrorSchema = z.strictObject({
  _tag: z.literal("BrowserAutomationRecordingTooLargeError"),
  ...recordingErrorFields,
});
export type BrowserAutomationRecordingTooLargeError = z.infer<
  typeof browserAutomationRecordingTooLargeErrorSchema
>;

export const browserAutomationRecordingDeadlineExpiredErrorSchema = z.strictObject({
  _tag: z.literal("BrowserAutomationRecordingDeadlineExpiredError"),
  ...recordingErrorFields,
});
export type BrowserAutomationRecordingDeadlineExpiredError = z.infer<
  typeof browserAutomationRecordingDeadlineExpiredErrorSchema
>;

export const BROWSER_AUTOMATION_ERROR_TAGS = [
  "BrowserAutomationRecordingTransferError",
  "BrowserAutomationRecordingTooLargeError",
  "BrowserAutomationRecordingDeadlineExpiredError",
  "BrowserAutomationUnavailableError",
  "BrowserAutomationNoAvailableHostError",
  "BrowserAutomationUnsupportedClientError",
  "BrowserAutomationTabNotFoundError",
  "BrowserAutomationTimeoutError",
  "BrowserAutomationControlInterruptedError",
  "BrowserAutomationExecutionError",
  "BrowserAutomationInvalidSelectorError",
  "BrowserAutomationTargetNotEditableError",
  "BrowserAutomationResultTooLargeError",
  "BrowserAutomationClientDisconnectedError",
  "BrowserAutomationRequestQueueClosedError",
  "BrowserAutomationRemoteUnavailableError",
  "BrowserAutomationMalformedResponseError",
] as const;
export type BrowserAutomationErrorTag = (typeof BROWSER_AUTOMATION_ERROR_TAGS)[number];

export const browserAutomationErrorSchema = z.discriminatedUnion("_tag", [
  browserAutomationRecordingTransferErrorSchema,
  browserAutomationRecordingTooLargeErrorSchema,
  browserAutomationRecordingDeadlineExpiredErrorSchema,
  browserAutomationUnavailableErrorSchema,
  browserAutomationNoAvailableHostErrorSchema,
  browserAutomationUnsupportedClientErrorSchema,
  browserAutomationTabNotFoundErrorSchema,
  browserAutomationTimeoutErrorSchema,
  browserAutomationControlInterruptedErrorSchema,
  browserAutomationExecutionErrorSchema,
  browserAutomationInvalidSelectorErrorSchema,
  browserAutomationTargetNotEditableErrorSchema,
  browserAutomationResultTooLargeErrorSchema,
  browserAutomationClientDisconnectedErrorSchema,
  browserAutomationRequestQueueClosedErrorSchema,
  browserAutomationRemoteUnavailableErrorSchema,
  browserAutomationMalformedResponseErrorSchema,
]);
export type BrowserAutomationError = z.infer<typeof browserAutomationErrorSchema>;

export function browserAutomationErrorMessage(error: BrowserAutomationError): string {
  switch (error._tag) {
    case "BrowserAutomationUnavailableError":
      return `Browser tools are off for this chat because the ${error.capability} capability is not granted. Do not retry them. Ask the user to enable browser access for the project.`;
    case "BrowserAutomationNoAvailableHostError":
      return `No browser automation host is available for ${error.operation} in environment ${error.environmentId}. The environment browser may be starting or reconnecting. Retry browser_status, then call browser_open if no tab is available. If it remains unavailable, report the browser connection failure.`;
    case "BrowserAutomationUnsupportedClientError":
      return `Browser automation client ${error.clientId} does not support ${error.operation}.`;
    case "BrowserAutomationTabNotFoundError":
      return error.tabId
        ? `Browser tab ${error.tabId} was not found for ${error.operation}. Omit tabId to use the current tab, or call browser_open.`
        : `No active browser tab was found for ${error.operation}. Call browser_open first.`;
    case "BrowserAutomationTimeoutError": {
      const summary = `Browser automation ${error.operation} timed out after ${error.timeoutMs}ms.`;
      const stages =
        error.pendingStages !== undefined && error.pendingStages.length > 0
          ? ` Waiting for: ${error.pendingStages.join(", ")}.`
          : "";
      const reason = error.reason === undefined ? "" : ` ${error.reason}`;
      return `${summary}${stages}${reason}`;
    }
    case "BrowserAutomationControlInterruptedError": {
      if (error.reason === "agentMismatch")
        return "This browser tab belongs to another agent session or a human. Open your own tab.";
      if (error.reason === "unclaimedTab")
        return "This tab has no agent owner. Ask the user to close it in the browser panel.";
      if (error.reason === "humanControl")
        return "A human controls this browser tab. Wait until they release control.";
      if (error.reason === "tabRequired")
        return "Multiple browser tabs belong to this session. Pass a tabId from browser_open or from the tabs listed by browser_status.";
      if (error.reason === "dialogPending")
        return "A browser dialog is pending. Read browser_status and resolve it with browser_dialog.";
      if (error.reason === "tabLimit")
        return "Too many server browser tabs are open. Close one with browser_close, or reuse a tabId from browser_status tabs.";
      if (error.reason === "closed") return "This browser tab is closed. Call browser_open.";
      if (error.reason === "interrupted")
        return "Browser control changed. Take a fresh snapshot before trying again.";
      return `Browser automation ${error.operation} was interrupted on client ${error.clientId}.`;
    }
    case "BrowserAutomationExecutionError":
      return error.reason === undefined
        ? `Browser automation ${error.operation} failed on client ${error.clientId}.`
        : `Browser automation ${error.operation} failed: ${error.reason}`;
    case "BrowserAutomationInvalidSelectorError": {
      if (error.staleRef)
        return "This element ref is stale. Navigation, dialogs, and new snapshots replace refs; take a fresh snapshot and use its refs.";
      if (error.selectorKind !== undefined && error.selectorLength !== undefined) {
        const guidance =
          error.selectorKind === "locator"
            ? "Use aria-ref=<ref> from the latest snapshot or a Playwright role/text selector; put CSS in selector."
            : "selector takes CSS; use locator for aria-ref=<ref>, role, or text targets.";
        return `Browser automation ${error.operation} received an invalid ${error.selectorKind} (${error.selectorLength} characters). ${guidance}`;
      }
      return `Browser automation ${error.operation} received an invalid selector.`;
    }
    case "BrowserAutomationTargetNotEditableError":
      if (error.selectorKind === "focused-element") {
        return `Browser automation ${error.operation} requires an editable focused element.`;
      }
      if (error.selectorKind !== undefined && error.selectorLength !== undefined) {
        return `Browser automation ${error.operation} requires an editable ${error.selectorKind} (${error.selectorLength} characters).`;
      }
      return `Browser automation ${error.operation} requires an editable target.`;
    case "BrowserAutomationResultTooLargeError":
      return error.maximumBytes === undefined
        ? `Browser automation ${error.operation} produced a result that is too large.`
        : `Browser automation ${error.operation} produced a result larger than ${error.maximumBytes} bytes.`;
    case "BrowserAutomationClientDisconnectedError":
      return `Browser automation client ${error.clientId} disconnected during ${error.operation}.`;
    case "BrowserAutomationRequestQueueClosedError":
      return `Browser automation client ${error.clientId} stopped accepting ${error.operation} requests.`;
    case "BrowserAutomationRemoteUnavailableError":
      return `Browser automation ${error.operation} is unavailable on client ${error.clientId}.`;
    case "BrowserAutomationMalformedResponseError":
      return `Browser automation client ${error.clientId} returned a malformed response for ${error.operation}.`;
    case "BrowserAutomationRecordingTransferError":
      return "Browser recording could not be saved to the agent environment.";
    case "BrowserAutomationRecordingTooLargeError":
      return "The recording exceeds 50 MiB. Make a shorter recording.";
    case "BrowserAutomationRecordingDeadlineExpiredError":
      return "The recording transfer deadline expired.";
  }
}
