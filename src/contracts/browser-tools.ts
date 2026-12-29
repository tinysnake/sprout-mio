import { z } from "zod";
import { browserTabIdSchema } from "./browser";
import {
  BROWSER_RECORDING_MAX_BYTES,
  BROWSER_RECORDING_STOP_TIMEOUT_MS,
  browserAutomationActInputSchema,
  browserAutomationDialogInputSchema,
  browserAutomationEvaluateInputSchema,
  browserAutomationNavigateInputSchema,
  browserAutomationOpenInputSchema,
  browserAutomationRecordingArtifactSchema,
  browserAutomationRecordingStatusSchema,
  browserAutomationResizeInputSchema,
  browserAutomationResizeResultSchema,
  browserAutomationSelectResultSchema,
  browserAutomationSetColorSchemeInputSchema,
  browserAutomationSetColorSchemeResultSchema,
  browserAutomationSnapshotMetadataSchema,
  browserAutomationSnapshotSchema,
  browserAutomationStatusSchema,
  browserAutomationTabTargetInputSchema,
  browserAutomationWaitForInputSchema,
} from "./browser-automation";
import { browserListResultSchema } from "./browser";
import { appIdPattern, ID_PREFIXES } from "./ids";

const id = (prefix: (typeof ID_PREFIXES)[keyof typeof ID_PREFIXES]) =>
  z.string().regex(appIdPattern(prefix));

const browserEnvironmentPortTargetSchema = z.strictObject({
  kind: z.literal("environment-port"),
  port: z.number().int().min(1).max(65_535).describe("Dev-server port here."),
  protocol: z.enum(["http", "https"]).optional().describe("Default http."),
  path: z.string().optional().describe("Path, query, and fragment, such as /settings?tab=account."),
});

export const browserToolInputSchemas = {
  browser_status: browserAutomationTabTargetInputSchema,
  browser_open: z
    .strictObject({
      ...browserAutomationOpenInputSchema.shape,
      target: browserEnvironmentPortTargetSchema.optional(),
    })
    .refine(
      (input) => !(input.tabId !== undefined && input.reuseExistingTab === false),
      "tabId cannot be combined with reuseExistingTab=false.",
    ),
  browser_dialog: browserAutomationDialogInputSchema,
  browser_navigate: browserAutomationNavigateInputSchema,
  browser_resize: browserAutomationResizeInputSchema,
  browser_set_appearance: browserAutomationSetColorSchemeInputSchema,
  browser_snapshot: z.strictObject({
    ...browserAutomationTabTargetInputSchema.shape,
    includeImage: z.boolean().optional().describe("Default false. True only to see the page."),
    save: z.boolean().optional().describe("Write PNG, return `screenshotPath`."),
  }),
  browser_act: browserAutomationActInputSchema,
  browser_evaluate: browserAutomationEvaluateInputSchema,
  browser_wait_for: browserAutomationWaitForInputSchema,
  browser_recording_start: browserAutomationTabTargetInputSchema,
  browser_recording_stop: browserAutomationTabTargetInputSchema,
  browser_list: z.strictObject({
    cursor: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).optional(),
  }),
  browser_close: z.strictObject({
    tabId: browserTabIdSchema,
  }),
} as const;

export type BrowserToolName = keyof typeof browserToolInputSchemas;

export const BROWSER_TOOL_NAMES = Object.keys(browserToolInputSchemas) as [
  BrowserToolName,
  ...BrowserToolName[],
];

export const browserToolNameSchema = z.enum(BROWSER_TOOL_NAMES);

export const browserToolDescriptions: Record<BrowserToolName, string> = {
  browser_status:
    "Report tab state: owner, dialog, URL, title, loading and viewport. No tab (`tabId:null`): try `browser_open`. `tabs`: thread tabs; `profiles`: logins. Read any tab; act on yours or unclaimed tabs without human control.",
  browser_open:
    "Open a browser tab in this thread and show it. For a dev server, pass `target` instead of `url`. `open=false` keeps it in the background. Reuses your current tab unless `tabId` or `reuseExistingTab=false` says otherwise. Parallel subagents in one session must each use `reuseExistingTab=false`, then their own returned `tabId`.",
  browser_dialog:
    "Answer `browser_status` dialogs. HTTP sign-in is user-only. Dismiss it with its `authChallengeId`.",
  browser_navigate:
    "Navigate the chosen tab. Pass `url` for a website, or `target:{kind:'environment-port',port}` for a dev server. Exactly one of `url` and `target`.",
  browser_resize:
    "Resize the chosen tab: {mode:'fill'}, {mode:'freeform',width,height}, or {mode:'preset',preset,orientation}. Changes CSS size only, not the user agent.",
  browser_set_appearance:
    "Set `prefers-color-scheme` for the chosen tab: 'dark', 'light', or 'system' to clear the override.",
  browser_snapshot:
    "Use it only when the current request asks for browser work, including checking an edit in the browser. Never use it unasked to verify your own edit, or to repeat a snapshot from an earlier turn. Works on a tab the user is driving. Returns page state, elements, diagnostics, and screenshot size. Target one element with `locator='aria-ref=<ref>'` from `accessibilityTree`, even in frames. Refs die on navigation, a new snapshot, or handoff. Text caps near 20 KB; on your own or an unclaimed tab, `browser_evaluate` reads more. To show a screenshot when asked: `save=true`, then embed ![alt](screenshotPath).",
  browser_act:
    "Act on the chosen tab. Target with `locator='aria-ref=<ref>'` from `browser_snapshot`; `x` and `y` go together. `timeoutMs` defaults to 15000. click: `button`, `clickCount` 1 to 3. type: literal `text`, `clear=true` replaces it. hover: shows menus or tooltips. select: `values` in one native <select>, by value or label; for a custom dropdown, click it open, then click the option. drag: `source` onto `target`. upload: absolute `paths` answer the file picker `browser_status` reports, [] cancels it, or a `locator` sets an <input type=file>. press: one `key`, such as 'Enter', with `modifiers`, to the focused element; click a field first to focus it. scroll: the tab, or one container with a locator; positive `deltaY` scrolls down, positive `deltaX` right.",
  browser_evaluate:
    "Run JavaScript in the page. It can change page state. Returns `{value}`, up to 64 KB. Needs your tab, or an unclaimed one. To read a tab the user drives, use `browser_snapshot`. Page tools write only on user request. Show results with `html_render`, never page tools.",
  browser_wait_for:
    "Wait until all given locator, selector, text, and URL conditions match in the chosen tab.",
  browser_recording_start: "Start recording the chosen tab.",
  browser_recording_stop:
    "Stop recording the chosen tab. Returns a local path to the recording file (max 50 MiB).",
  browser_list:
    "List this thread's browser tabs. Only `runtime:'server'` entries can be automated here. Others are in the user's local desktop app. Never pass a non-server `tabId` to a `browser_*` tool. Tell the user that tab is on their local desktop and this environment cannot reach it.",
  browser_close:
    "Close one browser tab this thread owns. Use it on a tab you opened for your own check when you finish.",
};

const emptyResultSchema = z.strictObject({});
const evaluateResultSchema = z.strictObject({
  value: z.unknown().describe("The JSON-serializable value the expression produced, or null."),
});
const recordingStartResultSchema = z.strictObject({
  ...browserAutomationRecordingStatusSchema.shape,
  maxSizeBytes: z.number().int(),
});
const listResultSchema = z.strictObject({
  ...browserListResultSchema.shape,
  nextCursor: z.number().int().min(0).nullable(),
});
const actResultSchema = z.union([browserAutomationSelectResultSchema, emptyResultSchema]);

export const browserToolResultSchemas = {
  browser_status: browserAutomationStatusSchema,
  browser_open: browserAutomationStatusSchema,
  browser_dialog: browserAutomationStatusSchema,
  browser_navigate: browserAutomationStatusSchema,
  browser_resize: browserAutomationResizeResultSchema,
  browser_set_appearance: browserAutomationSetColorSchemeResultSchema,
  browser_snapshot: z.union([
    browserAutomationSnapshotSchema,
    browserAutomationSnapshotMetadataSchema,
  ]),
  browser_act: actResultSchema,
  browser_evaluate: evaluateResultSchema,
  browser_wait_for: emptyResultSchema,
  browser_recording_start: recordingStartResultSchema,
  browser_recording_stop: browserAutomationRecordingArtifactSchema,
  browser_list: listResultSchema,
  browser_close: emptyResultSchema,
} as const satisfies Record<BrowserToolName, z.ZodType>;

export type BrowserToolResult = z.infer<(typeof browserToolResultSchemas)[BrowserToolName]>;

export const BROWSER_TOOL_RECORDING_MAX_SIZE_BYTES = BROWSER_RECORDING_MAX_BYTES;
export const BROWSER_TOOL_DEFAULT_TIMEOUT_MS = 15_000;

export function browserToolTimeoutMs(tool: BrowserToolName, input: unknown): number {
  if (tool === "browser_recording_stop") return BROWSER_RECORDING_STOP_TIMEOUT_MS;
  if (typeof input === "object" && input !== null && "timeoutMs" in input) {
    const timeoutMs = (input as { timeoutMs?: unknown }).timeoutMs;
    if (typeof timeoutMs === "number" && Number.isInteger(timeoutMs) && timeoutMs > 0)
      return timeoutMs;
  }
  return BROWSER_TOOL_DEFAULT_TIMEOUT_MS;
}

export const browserToolCallInputSchema = z.strictObject({
  projectId: id(ID_PREFIXES.project),
  tool: browserToolNameSchema,
  input: z.unknown(),
});
export type BrowserToolCallInput = z.infer<typeof browserToolCallInputSchema>;
