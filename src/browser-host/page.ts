import { randomUUID } from "node:crypto";
import { browserNowIso, browserNowMillis } from "./clock.ts";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type {
  CDPSession,
  ConsoleMessage,
  Download,
  FileChooser,
  Frame,
  Locator,
  Page,
} from "playwright-core";
import {
  type BrowserAgentSessionId,
  type BrowserAppearancePreference,
  type BrowserChatId,
  type BrowserGeneration,
  type BrowserProfileId,
  type BrowserRenderedViewportSize,
  type BrowserServerEpoch,
  type BrowserTabId,
  type BrowserViewportPresetId,
  type BrowserViewportSetting,
} from "../contracts/browser.ts";
import {
  type BrowserAutomationActionEvent,
  type BrowserAutomationClickInput,
  type BrowserAutomationColorScheme,
  type BrowserAutomationConsoleEntry,
  type BrowserAutomationDialogInput,
  type BrowserAutomationDragInput,
  type BrowserAutomationEvaluateInput,
  type BrowserAutomationHoverInput,
  type BrowserAutomationLoadError,
  type BrowserAutomationNavigateInput,
  type BrowserAutomationNetworkEntry,
  type BrowserAutomationPressInput,
  type BrowserAutomationRecordingArtifact,
  type BrowserAutomationResizeInput,
  type BrowserAutomationResizeResult,
  type BrowserAutomationScrollInput,
  type BrowserAutomationSelectInput,
  type BrowserAutomationSetColorSchemeInput,
  type BrowserAutomationSnapshot,
  type BrowserAutomationSnapshotInput,
  type BrowserAutomationSnapshotMetadata,
  type BrowserAutomationStatus,
  type BrowserAutomationTypeInput,
  type BrowserAutomationUploadInput,
  type BrowserAutomationWaitForInput,
} from "../contracts/browser-automation.ts";
import { normalizeBrowserUrl } from "../domain/browser-url.ts";
import { BrowserHostControlInterrupted, BrowserHostOperationError } from "./errors.ts";
import { checkBrowserNetworkUrl } from "./network-policy.ts";
import { rawAsset } from "./raw-asset.ts";
import {
  ACTION_TIMELINE_LIMIT,
  DEFAULT_ACTION_TIMEOUT_MS,
  DOWNLOAD_LIMIT,
  DOWNLOAD_MAX_BYTES,
  DIAGNOSTIC_BUFFER_LIMIT,
  MAX_EVALUATION_BYTES,
  MAX_SCREENSHOT_WIDTH,
  MAX_VISIBLE_TEXT_LENGTH,
  RECORDING_CURSOR_GLIDE_MS,
  RECORDING_FRAME_RATE,
  RECORDING_SCREENCAST,
  SNAPSHOT_TIMEOUT_MS,
  TREE_BOX,
} from "./limits.ts";
import { BROWSER_RECORDING_MAX_BYTES } from "../contracts/browser-automation.ts";

export const MASKED_VALUE = "••••••••";
export const DEFAULT_TIMEOUT_MS = DEFAULT_ACTION_TIMEOUT_MS;
export const NAVIGATION_TIMEOUT_MS = 15_000;
const FRAME_ANSWER_MS = 1_000;
const VALUE_TOO_LONG = "A password field holds a value too long to hide, so no snapshot was taken.";

const SNAPSHOT_SCRIPT = rawAsset("snapshot.raw.js");
const DOTTED_SCRIPT = rawAsset("maskedText.raw.js");
const SHRINK_IMAGE = rawAsset("shrinkImage.raw.js");
const RECORDING_ENCODER = rawAsset("recordingEncoder.raw.js");

const pageRefs = new WeakMap<Page, { generation: string; refs: Map<string, string> }>();
const refNamespace = randomUUID().slice(0, 8);
let snapshotSequence = 0;
const nextRefGeneration = () => `${refNamespace}-${(++snapshotSequence).toString(36)}`;

export const invalidateRefs = (page: Page) => {
  const state = pageRefs.get(page);
  if (state) {
    state.generation = nextRefGeneration();
    state.refs.clear();
  }
};

const refsFor = (page: Page) => {
  let state = pageRefs.get(page);
  if (!state) {
    state = { generation: nextRefGeneration(), refs: new Map<string, string>() };
    pageRefs.set(page, state);
    page.on("framenavigated", () => invalidateRefs(page));
    page.on("framedetached", () => invalidateRefs(page));
  }
  return state;
};

export const targetLocator = (
  page: Page,
  input: { readonly locator?: string | undefined; readonly selector?: string | undefined },
): Locator | null => {
  const selector = input.locator ?? input.selector;
  if (selector === undefined) return null;
  const engines = selector.replace(
    /\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g,
    " ",
  );
  if (/(?:^|>>)\s*\*?aria-ref\s*=/.test(engines)) {
    const ref = /^\s*aria-ref\s*=\s*(\S+)\s*$/.exec(selector)?.[1];
    const nativeRef = ref === undefined ? undefined : pageRefs.get(page)?.refs.get(ref);
    if (nativeRef === undefined) {
      throw new BrowserHostOperationError({
        tag: "BrowserAutomationInvalidSelectorError",
        message:
          "This element ref is stale or belongs to another tab. Take a fresh snapshot and use its locator.",
        detail: {
          staleRef: true,
          ...(input.locator !== undefined
            ? { selectorKind: "locator" }
            : { selectorKind: "selector" }),
          selectorLength: selector.length,
        },
      });
    }
    return page.locator(`aria-ref=${nativeRef}`);
  }
  return page.locator(selector);
};

export function withoutDataPayload(url: string): string {
  const value = url
    .replace(/^["']/, "")
    .replace(/\\(x[\da-f]{2}|u[\da-f]{4}|.)/gi, (_escape, code: string) =>
      code.length > 1
        ? String.fromCharCode(Number.parseInt(code.slice(1), 16))
        : ({ t: "\t", n: "\n", r: "\r", '"': '"', "\\": "\\" }[code] ?? "\u0001"),
    )
    .replace(/[\t\n\r]/g, "")
    .replace(/^[\u0000-\u0020]+/, "");
  const parsed = /^data:([^,;]*)/i.exec(value);
  if (!parsed) return url;
  const type = parsed[1]!.trim();
  const mediaType = /^[\w.+-]{1,64}\/[\w.+-]{1,64}$/.test(type) ? type : "";
  return `data:${mediaType},…`;
}

export const consoleText = (message: ConsoleMessage) =>
  message.args().length > 0
    ? message.text()
    : message.text().replace(/(?<![a-z\d])data:[^,;]*[,;][\s\S]*/i, withoutDataPayload);

export const withoutTreeDataPayloads = (tree: string) =>
  tree
    .split("\n")
    .map((line) => {
      const url = /^(\s*- \/url: )(.*)$/s.exec(line);
      return url ? url[1] + withoutDataPayload(url[2]!) : line;
    })
    .join("\n");

export const dottedPattern = (values: ReadonlyArray<string>) => {
  const sources = values
    .flatMap((value) => {
      const json = JSON.stringify(value).slice(1, -1);
      const quoted = value.replace(/[\\"\p{Cc}]/gu, (char) =>
        '\\"\b\f\n\r\t'.includes(char)
          ? JSON.stringify(char).slice(1, -1)
          : `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`,
      );
      const forms = [value, json, quoted].flatMap((form) => [form, form.replaceAll("'", "''")]);
      return [...new Set(forms)].map((form) => ({ form, word: value.length < 4 }));
    })
    .sort((a, b) => b.form.length - a.form.length)
    .map(({ form, word }) => {
      const literal = form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return word ? `(?<![\\p{L}\\p{N}_])${literal}(?![\\p{L}\\p{N}_])` : literal;
    });
  if (sources.length === 0) return undefined;
  const pattern = new RegExp(sources.join("|"), "gu");
  try {
    pattern.test("");
    pattern.test("\u2022");
  } catch {
    throw new BrowserHostOperationError({
      tag: "BrowserAutomationExecutionError",
      message: VALUE_TOO_LONG,
    });
  }
  return pattern;
};

export const TREE_LINE =
  /^(\s*- '?[^\s"':]+)( "(?:[^"\\]|\\.)*"| \/(?:.*?\/)?)?((?: \[(?:active|aria-hidden|checked(?:=mixed)?|disabled|expanded|invalid(?:=grammar|=spelling)?|level=\d+|pressed(?:=mixed)?|selected|ref=(?:f\d+)?e\d+|cursor=pointer|box=-?\d+,-?\d+,\d+,\d+)\])*'?)(:.*)?$/;

export const maskTree = (tree: string, dotted: RegExp) =>
  tree
    .split("\n")
    .map((line) => {
      const node = TREE_LINE.exec(line);
      const name = node?.[1]?.length ?? 0;
      const attributes = name + (node?.[2]?.length ?? 0);
      const end = attributes + (node?.[3]?.length ?? 0);
      const kept = (from: number, to: number) => to <= name || (from >= attributes && to <= end);
      return line.replace(dotted, (match: string, offset: number) =>
        kept(offset, offset + match.length) ? match : MASKED_VALUE,
      );
    })
    .join("\n");

type FrameElement = {
  readonly offsetWidth: number;
  readonly offsetHeight: number;
  readonly clientLeft: number;
  readonly clientTop: number;
  getBoundingClientRect(): { readonly width: number; readonly height: number };
};

const frameContentOffset = (element: unknown) => {
  const iframe = element as FrameElement;
  const style = (
    globalThis as unknown as {
      getComputedStyle: (element: unknown) => { paddingLeft: string; paddingTop: string };
    }
  ).getComputedStyle(iframe);
  const rect = iframe.getBoundingClientRect();
  const scaleX = rect.width / iframe.offsetWidth || 1;
  const scaleY = rect.height / iframe.offsetHeight || 1;
  return {
    x: (iframe.clientLeft + Number.parseFloat(style.paddingLeft)) * scaleX,
    y: (iframe.clientTop + Number.parseFloat(style.paddingTop)) * scaleY,
    scaleX,
    scaleY,
  };
};

export const withViewportBoxes = async (page: Page, tree: string) => {
  if (page.frames().length === 1) return tree;
  const lines = await Promise.all(
    tree.split("\n").map(async (line) => {
      const node = TREE_LINE.exec(line);
      const attributes = node?.[3] ?? "";
      const box = TREE_BOX.exec(attributes)?.slice(1).map(Number);
      if (!node || !box) return { line };
      const ref =
        /^\s*- iframe$/.test(node[1]!) && node[4] === ":" && /\[ref=(\w+)\]/.exec(attributes);
      const content = ref
        ? await page
            .locator(`aria-ref=${ref[1]}`)
            .evaluate(frameContentOffset, undefined, { timeout: 2_000 })
            .catch(() => undefined)
        : undefined;
      const start = node[1]!.length + (node[2]?.length ?? 0);
      return { line, box, attributes, start, content };
    }),
  );
  const enclosing: Array<{ indent: number; x: number; y: number; scaleX: number; scaleY: number }> =
    [];
  return lines
    .map(({ line, box, attributes, start, content }) => {
      const indent = line.search(/\S/);
      while (enclosing.length > 0 && indent <= enclosing.at(-1)!.indent) enclosing.pop();
      if (!box) return line;
      const frame = enclosing.at(-1) ?? { x: 0, y: 0, scaleX: 1, scaleY: 1 };
      const [left, top, width, height] = box as [number, number, number, number];
      const x = frame.x + left * frame.scaleX;
      const y = frame.y + top * frame.scaleY;
      if (content) {
        enclosing.push({
          indent,
          x: x + content.x * frame.scaleX,
          y: y + content.y * frame.scaleY,
          scaleX: frame.scaleX * content.scaleX,
          scaleY: frame.scaleY * content.scaleY,
        });
      }
      const shifted = [x, y, width * frame.scaleX, height * frame.scaleY].map(Math.round);
      return (
        line.slice(0, start) +
        attributes.replace(TREE_BOX, ` [box=${shifted.join(",")}]`) +
        line.slice(start + attributes.length)
      );
    })
    .join("\n");
};

export const pngSize = (base64: string): BrowserRenderedViewportSize => {
  const header = Buffer.from(base64.slice(0, 32), "base64");
  return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
};

export const jpegSize = (base64: string): BrowserRenderedViewportSize => {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) {
    throw new Error("Invalid JPEG screenshot.");
  }
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1]!;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const length = bytes.readUInt16BE(offset + 2);
    if (marker >= 0xc0 && marker <= 0xc3) {
      const height = bytes.readUInt16BE(offset + 5);
      const width = bytes.readUInt16BE(offset + 7);
      return { width, height };
    }
    offset += 2 + length;
  }
  throw new Error("Invalid JPEG screenshot.");
};

const scaledSize = (
  size: BrowserRenderedViewportSize,
  scale: number,
): BrowserRenderedViewportSize => ({
  width: Math.max(1, Math.round(size.width * scale)),
  height: Math.max(1, Math.round(size.height * scale)),
});

export interface CapturedImage {
  readonly data: string;
  readonly mimeType: "image/png" | "image/jpeg";
  readonly width: number;
  readonly height: number;
}

export const captureViewport = async (
  cdp: CDPSession,
  options: {
    readonly format?: "png" | "jpeg";
    readonly quality?: number;
    readonly timeoutMs?: number;
  } = {},
): Promise<string> => {
  const format = options.format ?? "png";
  const timeoutMs = options.timeoutMs ?? 3_000;
  const params: Record<string, unknown> = {
    format,
    fromSurface: true,
    captureBeyondViewport: false,
  };
  if (options.quality !== undefined) params.quality = options.quality;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new BrowserHostOperationError({
            tag: "BrowserAutomationTimeoutError",
            message: `The screenshot did not finish within ${timeoutMs}ms.`,
            detail: { timeoutMs, pendingStages: ["screenshot"] },
          }),
        ),
      timeoutMs,
    );
  });
  const captured = cdp.send("Page.captureScreenshot", params) as Promise<{ data: string }>;
  const { data } = await Promise.race([captured, expired]).finally(() => clearTimeout(timer));
  return data;
};

const shrinkImage = async (
  page: Page,
  data: string,
  mimeType: string,
  width: number,
  height: number,
): Promise<string> => {
  const expression = `(async () => { ${SHRINK_IMAGE}\nreturn await globalThis.__sproutShrinkImage(${JSON.stringify(data)}, ${JSON.stringify(mimeType)}, ${width}, ${height}); })()`;
  const shrunk = (await page.evaluate(expression)) as string;
  if (typeof shrunk !== "string") throw new Error("The snapshot could not shrink its screenshot.");
  return shrunk;
};

export const shrinkPng = async (page: Page, png: string, scale: number) => {
  const size = pngSize(png);
  return shrinkImage(
    page,
    png,
    "image/png",
    Math.round(size.width * scale),
    Math.round(size.height * scale),
  );
};

const answered = async <A>(
  promise: Promise<A>,
  limitMs = FRAME_ANSWER_MS,
): Promise<A | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), limitMs);
  });
  return Promise.race([promise.catch(() => undefined), late]).finally(() => clearTimeout(timer));
};

const pageChanged = () =>
  new BrowserHostOperationError({
    tag: "BrowserAutomationExecutionError",
    message: "The page changed while capturing its snapshot. Take another snapshot.",
  });

const snapshotTimedOut = (pendingStages?: ReadonlyArray<string>) =>
  new BrowserHostOperationError({
    tag: "BrowserAutomationTimeoutError",
    message: `Snapshot capture timed out after ${SNAPSHOT_TIMEOUT_MS}ms. Try the snapshot again.`,
    detail: { timeoutMs: SNAPSHOT_TIMEOUT_MS, pendingStages: pendingStages ?? [] },
  });

const frameUnanswered = () =>
  new BrowserHostOperationError({
    tag: "BrowserAutomationTimeoutError",
    message: `A frame on the page didn't answer within ${FRAME_ANSWER_MS}ms, so its content couldn't be checked for hidden values. Try the snapshot again.`,
    detail: { timeoutMs: FRAME_ANSWER_MS, pendingStages: ["frames"] },
  });

const parseNetError = (errorText: string): number => {
  const match = /net::(ERR_[A-Z_]+)/.exec(errorText)?.[1];
  return (
    {
      ERR_FAILED: -2,
      ERR_TIMED_OUT: -7,
      ERR_CONNECTION_CLOSED: -100,
      ERR_CONNECTION_RESET: -101,
      ERR_CONNECTION_REFUSED: -102,
      ERR_NAME_NOT_RESOLVED: -105,
      ERR_INTERNET_DISCONNECTED: -106,
      ERR_ADDRESS_UNREACHABLE: -109,
      ERR_CERT_AUTHORITY_INVALID: -202,
      ERR_EMPTY_RESPONSE: -324,
    }[match ?? ""] ?? -2
  );
};

const PRESET_SIZES: Record<BrowserViewportPresetId, { width: number; height: number }> = {
  "iphone-se": { width: 375, height: 667 },
  "iphone-xr": { width: 414, height: 896 },
  "iphone-12-pro": { width: 390, height: 844 },
  "iphone-14-pro-max": { width: 430, height: 932 },
  "pixel-7": { width: 412, height: 915 },
  "samsung-galaxy-s8-plus": { width: 360, height: 740 },
  "samsung-galaxy-s20-ultra": { width: 412, height: 915 },
  "ipad-mini": { width: 768, height: 1024 },
  "ipad-air": { width: 820, height: 1180 },
  "ipad-pro": { width: 1024, height: 1366 },
  "surface-pro-7": { width: 912, height: 1368 },
  "surface-duo": { width: 540, height: 720 },
  "galaxy-z-fold-5": { width: 344, height: 882 },
  "asus-zenbook-fold": { width: 853, height: 1280 },
  "samsung-galaxy-a51-71": { width: 412, height: 914 },
  "nest-hub": { width: 1024, height: 600 },
  "nest-hub-max": { width: 1280, height: 800 },
};

export function resolveViewportSetting(
  input: BrowserAutomationResizeInput,
): BrowserViewportSetting {
  if (input.mode === "fill") return { _tag: "fill" };
  if (input.mode === "preset" && input.preset !== undefined) {
    const preset = PRESET_SIZES[input.preset];
    const landscape = input.orientation === "landscape";
    const portrait = input.orientation === "portrait";
    const nativePortrait = preset.height >= preset.width;
    const shouldSwap = (landscape && nativePortrait) || (portrait && !nativePortrait);
    return {
      _tag: "preset",
      width: shouldSwap ? preset.height : preset.width,
      height: shouldSwap ? preset.width : preset.height,
      presetId: input.preset,
    };
  }
  if (input.width === undefined || input.height === undefined) {
    throw new BrowserHostOperationError({
      tag: "BrowserAutomationExecutionError",
      message: "Custom viewport requires width and height.",
    });
  }
  return { _tag: "freeform", width: input.width, height: input.height };
}

export interface TabContext {
  readonly environmentId: string;
  readonly chatId: BrowserChatId;
  readonly tabId: BrowserTabId;
  readonly agentSessionId: BrowserAgentSessionId;
  readonly generation: BrowserGeneration;
  readonly serverEpoch: BrowserServerEpoch;
}

export interface PendingHostDialog {
  readonly dialogId: string;
  readonly type: string;
  readonly message: string;
  readonly defaultValue: string;
  readonly authChallengeId?: string;
  readonly accept: (promptText?: string) => Promise<void>;
  readonly dismiss: () => Promise<void>;
}

export interface SavedDownload {
  readonly id: string;
  readonly fileName: string;
  readonly path: string;
  readonly sizeBytes: number;
  readonly url: string;
  readonly completedAt: string;
}

interface RecordingState {
  readonly startedAt: string;
  readonly encoderPage: Page;
  readonly session: CDPSession;
  readonly framesInFlight: Set<Promise<void>>;
  pendingFrame: { data: string; width: number } | null;
  stopping: boolean;
  tooLarge: boolean;
}

export interface BrowserTabOptions {
  readonly context: TabContext;
  readonly page: Page;
  readonly cdp: CDPSession;
  readonly profileId: BrowserProfileId;
  readonly isolationKey?: string;
  readonly isolatedContext: boolean;
  readonly openerTabId?: BrowserTabId;
  readonly downloadsDir: string;
  readonly recordingsDir: string;
  readonly closeContext: () => Promise<void>;
  readonly onClosed: (tab: BrowserTab) => void;
  readonly onPopup?: (page: Page, openerTabId: BrowserTabId) => Promise<void>;
  readonly recordingEncoderPage: () => Promise<Page>;
}

type TabSummary = NonNullable<BrowserAutomationStatus["tabs"]>[number];

export class BrowserTab {
  readonly environmentId: string;
  readonly chatId: BrowserChatId;
  readonly tabId: BrowserTabId;
  agentSessionId: BrowserAgentSessionId | null;
  generation: BrowserGeneration;
  serverEpoch: BrowserServerEpoch;
  readonly profileId: BrowserProfileId;
  readonly isolationKey: string | undefined;
  readonly isolatedContext: boolean;
  openerTabId: BrowserTabId | undefined;
  updatedAt: string;

  page: Page;
  cdp: CDPSession;
  viewportSetting: BrowserViewportSetting = { _tag: "fill" };
  colorScheme: BrowserAppearancePreference = "system";
  loading = false;
  loadError: BrowserAutomationLoadError | undefined;
  title = "";
  private lastUrl = "about:blank";
  consoleEntries: BrowserAutomationConsoleEntry[] = [];
  networkEntries: BrowserAutomationNetworkEntry[] = [];
  actionTimeline: BrowserAutomationActionEvent[] = [];
  pendingDialog: PendingHostDialog | null = null;
  pendingFileChooser: { chooser: FileChooser; accept: string } | null = null;
  downloads: SavedDownload[] = [];
  private downloadSeq = 0;
  private recording: RecordingState | null = null;
  private closing = false;
  private crashed = false;
  private readonly downloadWaiters = new Set<(failure?: Error) => void>();
  private readonly dialogWaiters = new Set<() => void>();
  private readonly options: BrowserTabOptions;
  private downloadBytes = 0;
  private downloadFailure: Error | undefined;
  private authInterceptionActive = false;

  constructor(options: BrowserTabOptions) {
    this.options = options;
    this.environmentId = options.context.environmentId;
    this.chatId = options.context.chatId;
    this.tabId = options.context.tabId;
    this.agentSessionId = options.context.agentSessionId;
    this.generation = options.context.generation;
    this.serverEpoch = options.context.serverEpoch;
    this.profileId = options.profileId;
    this.isolationKey = options.isolationKey;
    this.isolatedContext = options.isolatedContext;
    this.openerTabId = options.openerTabId;
    this.page = options.page;
    this.cdp = options.cdp;
    this.updatedAt = browserNowIso();
    this.attachPage();
  }

  private touch() {
    this.updatedAt = browserNowIso();
  }

  get authInterceptionAvailable(): boolean {
    return this.authInterceptionActive;
  }

  private attachPage() {
    const page = this.page;
    const requestFrame = (request: { frame(): Frame | null }) => {
      try {
        return request.frame();
      } catch {
        return null;
      }
    };
    refsFor(page);
    page.setDefaultTimeout(NAVIGATION_TIMEOUT_MS);
    page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
    page.on("framenavigated", (frame) => {
      if (this.page !== page) return;
      if (frame === page.mainFrame()) {
        this.loading = true;
        this.lastUrl = page.url();
        this.loadError = undefined;
        this.touch();
      }
      invalidateRefs(page);
    });
    page.on("framedetached", () => invalidateRefs(page));
    page.on("load", () => {
      if (this.page !== page) return;
      this.loading = false;
      this.touch();
    });
    page.on("domcontentloaded", () => {
      if (this.page !== page) return;
      this.loading = false;
    });
    page.on("request", (request) => {
      if (this.page !== page) return;
      if (request.isNavigationRequest() && requestFrame(request) === page.mainFrame()) {
        this.loading = true;
        this.lastUrl = request.url();
        this.touch();
      }
    });
    page.on("response", (response) => {
      if (this.page !== page) return;
      const request = response.request();
      this.pushNetwork({
        url: withoutDataPayload(response.url()).slice(0, 2048),
        method: request.method(),
        status: response.status(),
        failed: false,
        timestamp: browserNowIso(),
      });
      if (request.isNavigationRequest() && requestFrame(request) === page.mainFrame()) {
        if (response.status() >= 400) {
          this.loadError = {
            url: withoutDataPayload(response.url()),
            code: response.status(),
            description: response.statusText() || `HTTP ${response.status()}`,
          };
        } else {
          this.loadError = undefined;
        }
        this.touch();
      }
    });
    page.on("requestfailed", (request) => {
      if (this.page !== page) return;
      const failure = request.failure()?.errorText ?? "net::ERR_FAILED";
      const url = withoutDataPayload(request.url()).slice(0, 2048);
      this.pushNetwork({
        url,
        method: request.method(),
        status: null,
        failed: true,
        errorText: failure,
        timestamp: browserNowIso(),
      });
      if (request.isNavigationRequest() && requestFrame(request) === page.mainFrame()) {
        const code = parseNetError(failure);
        if (!failure.includes("ERR_ABORTED")) {
          this.loadError = { url, code, description: failure };
        }
        this.loading = false;
        this.touch();
      }
    });
    page.on("console", (message) => {
      if (this.page !== page) return;
      this.pushConsole({
        level: message.type(),
        text: consoleText(message).slice(0, 2_000),
        timestamp: browserNowIso(),
      });
    });
    page.on("pageerror", (error) => {
      if (this.page !== page) return;
      this.pushConsole({
        level: "error",
        text: `Uncaught ${String(error)}`.slice(0, 2_000),
        timestamp: browserNowIso(),
        source: "exception",
      });
    });
    page.on("dialog", (dialog) => {
      if (this.page !== page) return;
      if (this.closing && dialog.type() === "beforeunload") {
        void dialog.accept().catch(() => undefined);
        return;
      }
      if (this.pendingDialog?.type === "auth") {
        void this.pendingDialog.dismiss().catch(() => undefined);
      }
      this.pendingDialog = {
        dialogId: randomUUID(),
        type: dialog.type(),
        message: dialog.message(),
        defaultValue: dialog.defaultValue(),
        accept: (promptText) => dialog.accept(promptText),
        dismiss: () => dialog.dismiss(),
      };
      this.notifyDialog();
      this.touch();
    });
    page.on("download", (download) => {
      if (this.page !== page) return;
      void this.saveDownload(download);
    });
    page.on("filechooser", (chooser) => {
      if (this.page !== page) return;
      this.pendingFileChooser = { chooser, accept: "" };
      void chooser
        .element()
        .getAttribute("accept")
        .catch(() => "")
        .then((accept) => {
          if (this.pendingFileChooser?.chooser === chooser) {
            this.pendingFileChooser = { chooser, accept: accept ?? "" };
          }
        });
      this.touch();
    });
    page.on("popup", (popup) => {
      if (this.page !== page) return;
      if (this.options.onPopup) void this.options.onPopup(popup, this.tabId).catch(() => undefined);
    });
    page.on("close", () => {
      if (this.page !== page) return;
      if (!this.closing) {
        this.closing = true;
        if (this.isolatedContext) void this.options.closeContext().catch(() => undefined);
        this.options.onClosed(this);
      }
    });
    page.on("crash", () => {
      if (this.page === page) void this.reopenAfterCrash();
    });
    void this.attachAuthInterception();
  }

  private async attachAuthInterception() {
    const cdp = this.cdp;
    try {
      cdp.on("Fetch.requestPaused", (event: any) => {
        void (async () => {
          const decision = await checkBrowserNetworkUrl(String(event.request?.url ?? ""));
          if (!decision.allowed) {
            await cdp
              .send("Fetch.failRequest", {
                requestId: event.requestId,
                errorReason: "BlockedByClient",
              })
              .catch(() => undefined);
            return;
          }
          await cdp
            .send("Fetch.continueRequest", { requestId: event.requestId })
            .catch(() => undefined);
        })();
      });
      cdp.on("Fetch.authRequired", (event: any) => {
        const challenge = event.authChallenge;
        const requestId = event.requestId;
        const respond = (response: Record<string, unknown>) =>
          cdp.send("Fetch.continueWithAuth", {
            requestId,
            authChallengeResponse: response as never,
          });
        if (this.closing || this.pendingDialog) {
          void respond({ response: "CancelAuth" }).catch(() => undefined);
          return;
        }
        this.pendingDialog = {
          dialogId: randomUUID(),
          type: "auth",
          authChallengeId: randomUUID(),
          message: `${challenge.source === "Proxy" ? "The proxy " : ""}${challenge.origin ?? ""} asks you to sign in.${challenge.realm ? ` It says: ${challenge.realm}` : ""}`,
          defaultValue: "",
          accept: () => {
            throw new BrowserHostControlInterrupted(
              "dialogPending",
              "Enter HTTP sign-in credentials in the Browser panel.",
            );
          },
          dismiss: async () => {
            await respond({ response: "CancelAuth" });
          },
        };
        this.notifyDialog();
        this.touch();
      });
      await cdp.send("Fetch.enable", {
        handleAuthRequests: true,
        patterns: [{ urlPattern: "*", requestStage: "Request" }],
      });
      this.authInterceptionActive = true;
    } catch {
      this.authInterceptionActive = false;
    }
  }

  private pushNetwork(entry: BrowserAutomationNetworkEntry) {
    this.networkEntries.push(entry);
    if (this.networkEntries.length > DIAGNOSTIC_BUFFER_LIMIT) this.networkEntries.shift();
  }

  private pushConsole(entry: BrowserAutomationConsoleEntry) {
    this.consoleEntries.push(entry);
    if (this.consoleEntries.length > DIAGNOSTIC_BUFFER_LIMIT) this.consoleEntries.shift();
  }

  recordAction(action: string): {
    finish(status: "succeeded" | "failed" | "interrupted", error?: string): void;
  } {
    const id = randomUUID();
    const startedAt = browserNowIso();
    const event: BrowserAutomationActionEvent = { id, action, status: "running", startedAt };
    this.actionTimeline.push(event);
    if (this.actionTimeline.length > ACTION_TIMELINE_LIMIT) this.actionTimeline.shift();
    return {
      finish: (status, error) => {
        event.status = status;
        event.completedAt = browserNowIso();
        if (error !== undefined) event.error = error.slice(0, 500);
        this.touch();
      },
    };
  }

  private async reopenAfterCrash() {
    if (this.closing || this.crashed) return;
    this.crashed = true;
    this.loading = false;
    this.loadError = {
      url: withoutDataPayload(this.lastUrl),
      code: -2,
      description: "The page crashed.",
    };
    this.pendingDialog = null;
    this.touch();
    const oldPage = this.page;
    const oldCdp = this.cdp;
    try {
      await oldCdp.detach().catch(() => undefined);
      const context = oldPage.context();
      const page = await context.newPage();
      this.page = page;
      this.cdp = await context.newCDPSession(page);
      this.crashed = false;
      this.attachPage();
      if (this.lastUrl !== "about:blank" && /^https?:/i.test(this.lastUrl)) {
        await page
          .goto(this.lastUrl, { waitUntil: "load", timeout: NAVIGATION_TIMEOUT_MS })
          .catch(() => undefined);
      }
      await oldPage.close().catch(() => undefined);
      this.loadError = undefined;
      this.touch();
    } catch {}
  }

  private async saveDownload(download: Download) {
    let target: string | undefined;
    try {
      this.downloadSeq += 1;
      const id = `dl_${this.downloadSeq.toString(36)}_${randomUUID().slice(0, 8)}`;
      const dir = join(this.options.downloadsDir, this.tabId);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const rawName = download.suggestedFilename() || "download";
      const safeName = rawName.replace(/[/\\\0]/g, "_").slice(0, 200) || "download";
      const fileName = `${id}-${safeName}`;
      target = join(dir, fileName);
      await download.saveAs(target);
      const info = await stat(target);
      if (this.downloadBytes + info.size > DOWNLOAD_MAX_BYTES) {
        throw new Error("The download exceeds the browser download size limit.");
      }
      const entry: SavedDownload = {
        id,
        fileName: safeName,
        path: target,
        sizeBytes: info.size,
        url: withoutDataPayload(download.url()),
        completedAt: browserNowIso(),
      };
      this.downloads.push(entry);
      this.downloadBytes += info.size;
      while (this.downloads.length > DOWNLOAD_LIMIT) {
        const removed = this.downloads.shift();
        if (removed) {
          this.downloadBytes -= removed.sizeBytes;
          await rm(removed.path, { force: true }).catch(() => undefined);
        }
      }
      this.downloadFailure = undefined;
      for (const wake of this.downloadWaiters) wake();
      this.downloadWaiters.clear();
      this.touch();
    } catch (cause) {
      if (target !== undefined) await rm(target, { force: true }).catch(() => undefined);
      this.downloadFailure = cause instanceof Error ? cause : new Error(String(cause));
      for (const wake of this.downloadWaiters) wake(this.downloadFailure);
      this.downloadWaiters.clear();
    } finally {
      await download.delete().catch(() => undefined);
    }
  }

  waitForDownload(previousCount: number, timeoutMs: number): Promise<SavedDownload> {
    if (this.downloadFailure) {
      const failure = this.downloadFailure;
      this.downloadFailure = undefined;
      return Promise.reject(failure);
    }
    if (this.downloads.length > previousCount) return Promise.resolve(this.downloads.at(-1)!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.downloadWaiters.delete(release);
        reject(new Error("Timed out waiting for the download to save."));
      }, timeoutMs);
      const release = (failure?: Error) => {
        if (failure) {
          clearTimeout(timer);
          this.downloadWaiters.delete(release);
          reject(failure);
          return;
        }
        if (this.downloads.length > previousCount) {
          clearTimeout(timer);
          this.downloadWaiters.delete(release);
          resolve(this.downloads.at(-1)!);
        }
      };
      this.downloadWaiters.add(release);
      release();
    });
  }

  private notifyDialog() {
    for (const resolve of this.dialogWaiters) resolve();
    this.dialogWaiters.clear();
  }

  private orDialog<A, B>(work: Promise<A>, onDialog: () => B): Promise<A | B> {
    void work.catch(() => undefined);
    let resolveOpened!: () => void;
    const opened = new Promise<void>((resolve) => {
      resolveOpened = resolve;
      this.dialogWaiters.add(resolve);
      if (this.pendingDialog) resolve();
    });
    return Promise.race([work, opened.then(onDialog)]).finally(() => {
      this.dialogWaiters.delete(resolveOpened);
    });
  }

  assertNoDialogPending() {
    if (this.pendingDialog) {
      throw new BrowserHostControlInterrupted(
        "dialogPending",
        "A browser dialog is pending. Read browser_status and resolve it with browser_dialog.",
      );
    }
  }

  async status(input: {
    readonly agentSessionId: string | null;
    readonly tabs: ReadonlyArray<TabSummary>;
    readonly profiles: NonNullable<BrowserAutomationStatus["profiles"]>;
    readonly defaultProfileId: string;
  }): Promise<BrowserAutomationStatus> {
    this.assertNotClosed();
    const url = this.loadError
      ? this.loadError.url
      : withoutDataPayload(this.crashed ? "about:blank" : this.lastUrl);
    const title = await Promise.race([
      this.page.title().catch(() => this.title),
      new Promise<string>((resolve) => setTimeout(() => resolve(this.title), 250)),
    ]);
    this.title = title.slice(0, 512);
    const viewport = this.page.viewportSize() ?? { width: 1280, height: 800 };
    const ownedByCaller =
      input.agentSessionId !== null && this.agentSessionId === input.agentSessionId;
    return {
      environmentId: this.environmentId,
      chatId: this.chatId,
      agentSessionId: input.agentSessionId,
      serverEpoch: this.serverEpoch,
      available: true,
      visible: false,
      tabId: this.tabId,
      url: url.slice(0, 2048),
      title: this.title,
      loading: this.loading,
      ...(this.loadError ? { loadError: this.loadError } : {}),
      control: {
        owner: this.agentSessionId === null ? "unclaimed" : "agent",
        ownedByCaller,
        generation: this.generation,
      },
      dialog: this.pendingDialog
        ? {
            dialogId: this.pendingDialog.dialogId,
            type: this.pendingDialog.type,
            message: this.pendingDialog.message,
            defaultValue: this.pendingDialog.defaultValue,
            ...(this.pendingDialog.authChallengeId
              ? { authChallengeId: this.pendingDialog.authChallengeId }
              : {}),
          }
        : null,
      viewportSetting: this.viewportSetting,
      viewport,
      fileChooser: this.pendingFileChooser
        ? {
            multiple: this.pendingFileChooser.chooser.isMultiple(),
            accept: this.pendingFileChooser.accept,
          }
        : null,
      downloads: this.downloads.map((download) => ({
        fileName: download.fileName,
        path: download.path,
        sizeBytes: download.sizeBytes,
        url: download.url,
        completedAt: download.completedAt,
      })),
      tabs: [...input.tabs],
      profiles: input.profiles,
      defaultProfileId: input.defaultProfileId,
    };
  }

  emptyStatus(input: {
    readonly agentSessionId: string | null;
    readonly tabs: ReadonlyArray<TabSummary>;
    readonly profiles: NonNullable<BrowserAutomationStatus["profiles"]>;
    readonly defaultProfileId: string;
    readonly available?: boolean;
    readonly notVisibleReason?: string;
  }): BrowserAutomationStatus {
    return {
      environmentId: this.environmentId,
      chatId: this.chatId,
      agentSessionId: input.agentSessionId,
      serverEpoch: this.serverEpoch,
      available: input.available ?? true,
      visible: false,
      ...(input.notVisibleReason ? { notVisibleReason: input.notVisibleReason } : {}),
      tabId: null,
      url: null,
      title: null,
      loading: false,
      tabs: [...input.tabs],
      profiles: input.profiles,
      defaultProfileId: input.defaultProfileId,
      ...(this.pendingDialog
        ? {
            dialog: {
              dialogId: this.pendingDialog.dialogId,
              type: this.pendingDialog.type,
              message: this.pendingDialog.message,
              defaultValue: this.pendingDialog.defaultValue,
              ...(this.pendingDialog.authChallengeId
                ? { authChallengeId: this.pendingDialog.authChallengeId }
                : {}),
            },
          }
        : {}),
    };
  }

  private assertNotClosed() {
    if (this.closing || this.page.isClosed()) {
      throw new BrowserHostControlInterrupted(
        "closed",
        "This browser tab is closed. Call browser_open.",
      );
    }
  }

  assertOwnedBy(agentSessionId: string, action: boolean) {
    this.assertNotClosed();
    if (!action) return;
    if (this.agentSessionId !== agentSessionId) {
      throw new BrowserHostControlInterrupted(
        "agentMismatch",
        "This browser tab belongs to another agent session or a human. Open your own tab.",
      );
    }
  }

  async navigate(
    input: BrowserAutomationNavigateInput,
    timeoutMs: number,
  ): Promise<BrowserAutomationStatus | null> {
    this.assertNoDialogPending();
    const rawUrl =
      input.url !== undefined ? normalizeBrowserUrl(input.url) : this.resolveTarget(input.target!);
    const readiness = input.readiness ?? "load";
    const timeout = Math.min(input.timeoutMs ?? timeoutMs, NAVIGATION_TIMEOUT_MS);
    this.loadError = undefined;
    this.loading = readiness !== "none";
    try {
      const work = (async () => {
        await this.page.goto(rawUrl, {
          waitUntil:
            readiness === "none"
              ? "commit"
              : readiness === "domContentLoaded"
                ? "domcontentloaded"
                : "load",
          timeout,
        });
        if (readiness !== "none") {
          await this.page.waitForLoadState(
            readiness === "domContentLoaded" ? "domcontentloaded" : "load",
            { timeout },
          );
        }
        this.loading = false;
        this.lastUrl = this.page.url();
        this.touch();
        return null;
      })();
      void work.catch(() => undefined);
      await this.orDialog(work, () => null);
      return null;
    } catch (cause) {
      if (cause instanceof Error && cause.message.includes("Download is starting")) {
        this.loading = false;
        return null;
      }
      if (cause instanceof Error && cause.name === "TimeoutError") throw cause;
      const message = cause instanceof Error ? cause.message : String(cause);
      if (message.includes("net::ERR_")) {
        const code = parseNetError(message);
        this.loadError = {
          url: withoutDataPayload(rawUrl),
          code,
          description: message.split("\n")[0] ?? message,
        };
        this.loading = false;
        this.touch();
        return null;
      }
      throw cause;
    }
  }

  private resolveTarget(target: NonNullable<BrowserAutomationNavigateInput["target"]>): string {
    if (target.kind === "url") return normalizeBrowserUrl(target.url);
    const protocol = target.protocol ?? "http";
    const path =
      target.path === undefined
        ? "/"
        : target.path.startsWith("/")
          ? target.path
          : `/${target.path}`;
    return normalizeBrowserUrl(`${protocol}://localhost:${target.port}${path}`);
  }

  async snapshot(
    input: BrowserAutomationSnapshotInput,
    timeoutMs: number,
  ): Promise<BrowserAutomationSnapshot | BrowserAutomationSnapshotMetadata> {
    this.assertNotClosed();
    const deadline = browserNowMillis() + Math.min(SNAPSHOT_TIMEOUT_MS, timeoutMs);
    const metadataOnly = input.pixelsRequired === false;
    const attempt = async (): Promise<
      BrowserAutomationSnapshot | BrowserAutomationSnapshotMetadata
    > => {
      const viewport = this.page.viewportSize() ?? { width: 1280, height: 800 };
      const scale = Math.min(1, MAX_SCREENSHOT_WIDTH / (viewport.width * 2));
      const state = refsFor(this.page);
      invalidateRefs(this.page);
      const generation = state.generation;
      const framesBefore = this.page.frames();
      const before = await this.readMaskedValues(framesBefore);
      if (before.unread) throw frameUnanswered();
      const screenshotPromise = (
        metadataOnly
          ? captureViewport(this.cdp, { format: "jpeg", quality: 10, timeoutMs: 3_000 }).then(
              async (data) => ({
                metadata: scaledSize(jpegSize(data), scale),
                data: undefined as string | undefined,
                full: undefined as { data: string; width: number; height: number } | undefined,
                mimeType: "image/jpeg" as const,
              }),
            )
          : captureViewport(this.cdp, { format: "png", timeoutMs: 3_000 }).then(async (full) => {
              const fullSize = pngSize(full);
              if (scale < 1) {
                const data = await shrinkPng(this.page, full, scale);
                return {
                  metadata: pngSize(data),
                  data,
                  full: input.fullScreenshot ? { data: full, ...fullSize } : undefined,
                  mimeType: "image/png" as const,
                };
              }
              return {
                metadata: fullSize,
                data: full,
                full: undefined,
                mimeType: "image/png" as const,
              };
            })
      );
      void screenshotPromise.catch(() => undefined);
      const pageState = (
        this.page.evaluate(SNAPSHOT_SCRIPT) as Promise<{
          url: string;
          title: string;
          loading: boolean;
          visibleText: string;
        }>
      );
      void pageState.catch(() => undefined);
      const tree = await Promise.race([
        this.page.ariaSnapshot({
          mode: "ai",
          boxes: true,
          timeout: Math.max(1, Math.min(5_000, deadline - browserNowMillis() - 500)),
        }),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(snapshotTimedOut(["accessibility tree"])),
            Math.max(1, deadline - browserNowMillis()),
          ),
        ),
      ]);
      const after = await this.readMaskedValues(framesBefore);
      if (after.unread) throw frameUnanswered();
      const [stateResult, screenshot] = await Promise.all([pageState, screenshotPromise]);
      if (
        before.values.some(
          (values, index) => JSON.stringify(values) !== JSON.stringify(after.values[index]),
        )
      ) {
        throw pageChanged();
      }
      const dotted = dottedPattern(after.values.flat());
      const mask = (text: string) => (dotted ? text.replace(dotted, MASKED_VALUE) : text);
      const redacted = withoutTreeDataPayloads(await withViewportBoxes(this.page, tree));
      const accessibilityTree = (dotted ? maskTree(redacted, dotted) : redacted)
        .slice(0, MAX_VISIBLE_TEXT_LENGTH)
        .replace(/\[ref=((?:f\d+)?e\d+)\]/g, (_match, nativeRef: string) => {
          const ref = `browser-${generation}-${nativeRef}`;
          state.refs.set(ref, nativeRef);
          return `[ref=${ref}]`;
        });
      if (state.generation !== generation) throw pageChanged();
      const common = {
        environmentId: this.environmentId,
        chatId: this.chatId,
        tabId: this.tabId,
        agentSessionId: this.agentSessionId,
        generation: this.generation,
        serverEpoch: this.serverEpoch,
        url: withoutDataPayload(stateResult.url || this.page.url()),
        title: stateResult.title.slice(0, 512),
        loading: stateResult.loading || this.loading,
        ...(this.loadError ? { loadError: this.loadError } : {}),
        visibleText: mask(stateResult.visibleText).slice(0, MAX_VISIBLE_TEXT_LENGTH),
        accessibilityTree,
        consoleEntries: [...this.consoleEntries],
        networkEntries: [...this.networkEntries],
        actionTimeline: [...this.actionTimeline],
      };
      if (metadataOnly) {
        return {
          ...common,
          screenshot: screenshot.metadata,
        } satisfies BrowserAutomationSnapshotMetadata;
      }
      return {
        ...common,
        screenshot: {
          mimeType: "image/png" as const,
          data: screenshot.data!,
          ...screenshot.metadata,
        },
        ...(screenshot.full
          ? {
              fullScreenshot: {
                data: screenshot.full.data,
                width: screenshot.full.width,
                height: screenshot.full.height,
              },
            }
          : {}),
      } satisfies BrowserAutomationSnapshot;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(snapshotTimedOut()),
        Math.max(1, Math.min(SNAPSHOT_TIMEOUT_MS, timeoutMs)),
      );
    });
    try {
      const work = Promise.race([attempt(), expired]);
      void work.catch(() => undefined);
      return await this.orDialog(work, () => {
        throw new BrowserHostControlInterrupted(
          "dialogPending",
          "A browser dialog is pending. Read browser_status and resolve it with browser_dialog.",
        );
      });
    } catch (cause) {
      if (cause instanceof Error && cause.name === "TimeoutError") {
        throw new BrowserHostOperationError({
          tag: "BrowserAutomationTimeoutError",
          message: `Snapshot capture timed out after ${Math.min(SNAPSHOT_TIMEOUT_MS, timeoutMs)}ms. Try the snapshot again.`,
          detail: { timeoutMs: Math.min(SNAPSHOT_TIMEOUT_MS, timeoutMs), pendingStages: [] },
        });
      }
      throw cause;
    } finally {
      clearTimeout(timer);
    }
  }

  private async readMaskedValues(frames: ReadonlyArray<Frame>): Promise<{
    readonly values: ReadonlyArray<ReadonlyArray<string>>;
    readonly unread: boolean;
  }> {
    let unread = false;
    const values = await Promise.all(
      frames.map(async (frame) => {
        if (frame.isDetached()) return [];
        const values = await answered(
          frame.evaluate(DOTTED_SCRIPT) as Promise<Array<string>>,
          FRAME_ANSWER_MS,
        );
        if (values === undefined) unread = true;
        return values ?? [];
      }),
    );
    return { values, unread };
  }

  async click(
    input: BrowserAutomationClickInput,
    timeoutMs: number,
  ): Promise<{ x: number; y: number }> {
    this.assertNoDialogPending();
    const timeout = Math.min(input.timeoutMs ?? timeoutMs, 60_000);
    const locator = targetLocator(this.page, input);
    const point = await this.targetPoint(locator, input, timeout);
    const options = {
      button: input.button ?? "left",
      clickCount: input.clickCount ?? 1,
      timeout,
    } as const;
    await this.orDialog(
      locator === null ? this.page.mouse.click(point.x, point.y, options) : locator.click(options),
      () => undefined,
    );
    this.touch();
    return point;
  }

  async hover(
    input: BrowserAutomationHoverInput,
    timeoutMs: number,
  ): Promise<{ x: number; y: number }> {
    this.assertNoDialogPending();
    const timeout = Math.min(input.timeoutMs ?? timeoutMs, 60_000);
    const locator = targetLocator(this.page, input);
    const point = await this.targetPoint(locator, input, timeout);
    if (locator === null) await this.page.mouse.move(point.x, point.y);
    else await locator.hover({ timeout });
    this.touch();
    return point;
  }

  private async targetPoint(
    locator: Locator | null,
    input: { readonly x?: number | undefined; readonly y?: number | undefined },
    timeout: number,
  ): Promise<{ x: number; y: number }> {
    if (locator === null) return { x: input.x ?? 0, y: input.y ?? 0 };
    await locator.scrollIntoViewIfNeeded({ timeout });
    const box = await locator.boundingBox({ timeout });
    if (box) return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const viewport = this.page.viewportSize();
    return { x: (viewport?.width ?? 0) / 2, y: (viewport?.height ?? 0) / 2 };
  }

  async type(input: BrowserAutomationTypeInput, timeoutMs: number): Promise<void> {
    this.assertNoDialogPending();
    const timeout = Math.min(input.timeoutMs ?? timeoutMs, 60_000);
    const locator = targetLocator(this.page, input);
    const selectorKind =
      input.locator !== undefined
        ? "locator"
        : input.selector !== undefined
          ? "selector"
          : undefined;
    const selectorLength = (input.locator ?? input.selector)?.length;
    if (locator !== null) {
      await locator.click({ timeout });
      if (input.clear) await locator.fill("", { timeout });
      else {
        await locator.press(process.platform === "darwin" ? "Meta+End" : "Control+End", {
          timeout,
        });
      }
      if (input.text.length > 0) await this.page.keyboard.type(input.text);
      this.touch();
      return;
    }
    const editable = await this.page.evaluate(() => {
      const active = document.activeElement as HTMLElement | null;
      if (!active) return false;
      if (active.isContentEditable) return true;
      if (active.tagName === "TEXTAREA")
        return (
          !(active as HTMLTextAreaElement).disabled && !(active as HTMLTextAreaElement).readOnly
        );
      if (active.tagName === "INPUT") {
        const input = active as HTMLInputElement;
        const nonText = [
          "button",
          "checkbox",
          "color",
          "file",
          "hidden",
          "image",
          "radio",
          "range",
          "reset",
          "submit",
        ];
        return !nonText.includes(input.type) && !input.disabled && !input.readOnly;
      }
      return false;
    });
    if (!editable) {
      throw new BrowserHostOperationError({
        tag: "BrowserAutomationTargetNotEditableError",
        message: "Browser automation type requires an editable focused element.",
        detail: {
          selectorKind: selectorKind ?? "focused-element",
          ...(selectorLength === undefined ? {} : { selectorLength }),
        },
      });
    }
    if (input.clear) {
      await this.page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
      await this.page.keyboard.press("Backspace");
    }
    if (input.text.length > 0) await this.page.keyboard.type(input.text);
    this.touch();
  }

  async press(input: BrowserAutomationPressInput, timeoutMs: number): Promise<void> {
    this.assertNoDialogPending();
    const timeout = Math.min(timeoutMs, 60_000);
    const key = input.key === " " ? "Space" : input.key;
    const combo = [...(input.modifiers ?? []), key].join("+");
    await Promise.race([
      this.page.keyboard.press(combo),
      new Promise<never>((_, reject) =>
        setTimeout(
          () =>
            reject(
              new BrowserHostOperationError({
                tag: "BrowserAutomationTimeoutError",
                message: `Press did not finish within ${timeout}ms.`,
                detail: { timeoutMs: timeout },
              }),
            ),
          timeout,
        ),
      ),
    ]);
    this.touch();
  }

  async scroll(input: BrowserAutomationScrollInput): Promise<void> {
    this.assertNoDialogPending();
    const deltaX = input.deltaX ?? 0;
    const deltaY = input.deltaY ?? 0;
    const locator = targetLocator(this.page, input);
    if (locator === null) {
      await this.page.mouse.wheel(deltaX, deltaY);
    } else {
      await locator.evaluate(
        (element, deltas) => {
          const target = element as HTMLElement;
          if (typeof target.scrollBy === "function") target.scrollBy(deltas.x, deltas.y);
          else {
            target.scrollLeft += deltas.x;
            target.scrollTop += deltas.y;
          }
        },
        { x: deltaX, y: deltaY },
      );
    }
    this.touch();
  }

  async select(
    input: BrowserAutomationSelectInput,
    timeoutMs: number,
  ): Promise<{ selected: string[] }> {
    this.assertNoDialogPending();
    const timeout = Math.min(input.timeoutMs ?? timeoutMs, 60_000);
    const locator = targetLocator(this.page, input);
    if (locator === null) {
      throw new BrowserHostOperationError({
        tag: "BrowserAutomationExecutionError",
        message: "Select requires a selector or locator.",
      });
    }
    const selected = await locator.selectOption(input.values, { timeout });
    this.touch();
    return { selected };
  }

  async drag(input: BrowserAutomationDragInput, timeoutMs: number): Promise<void> {
    this.assertNoDialogPending();
    const timeout = Math.min(input.timeoutMs ?? timeoutMs, 60_000);
    const source = targetLocator(this.page, { locator: input.source });
    const target = targetLocator(this.page, { locator: input.target });
    if (!source || !target)
      throw new BrowserHostOperationError({
        tag: "BrowserAutomationExecutionError",
        message: "Drag requires source and target locators.",
      });
    await source.dragTo(target, { timeout, steps: 5 });
    this.touch();
  }

  async upload(input: BrowserAutomationUploadInput, timeoutMs: number): Promise<void> {
    this.assertNoDialogPending();
    const relative = input.paths.find((path) => !isAbsolute(path));
    if (relative !== undefined) {
      throw new BrowserHostOperationError({
        tag: "BrowserAutomationExecutionError",
        message: `Upload paths must be absolute: ${relative}`,
      });
    }
    const locator = targetLocator(this.page, input);
    const timeout = Math.min(input.timeoutMs ?? timeoutMs, 60_000);
    if (locator !== null) {
      await locator.setInputFiles(input.paths, { timeout });
      this.touch();
      return;
    }
    const open = this.pendingFileChooser;
    if (!open) {
      throw new BrowserHostOperationError({
        tag: "BrowserAutomationExecutionError",
        message:
          "No file picker is open. Click the page's upload control first, or pass the file input's locator.",
      });
    }
    if (input.paths.length > 1 && !open.chooser.isMultiple()) {
      throw new BrowserHostOperationError({
        tag: "BrowserAutomationExecutionError",
        message: "This file picker accepts one file.",
      });
    }
    if (input.paths.length > 0) await open.chooser.setFiles([...input.paths], { timeout });
    if (this.pendingFileChooser?.chooser === open.chooser) this.pendingFileChooser = null;
    this.touch();
  }

  async evaluate(input: BrowserAutomationEvaluateInput, timeoutMs: number): Promise<unknown> {
    this.assertNoDialogPending();
    const timeout = Math.min(timeoutMs, 60_000);
    const evaluateExpression = async (replMode: boolean) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          void this.cdp.send("Runtime.terminateExecution").catch(() => undefined);
          reject(
            new BrowserHostOperationError({
              tag: "BrowserAutomationTimeoutError",
              message: `Evaluation did not finish within ${timeout}ms and was stopped.`,
              detail: { timeoutMs: timeout },
            }),
          );
        }, timeout);
      });
      try {
        const result = (await Promise.race([
          this.cdp.send("Runtime.evaluate", {
            expression: input.expression,
            awaitPromise: input.awaitPromise ?? true,
            returnByValue: true,
            ...(replMode ? { replMode: true } : {}),
          }),
          expired,
        ])) as {
          result?: { value?: unknown; type?: string };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        };
        if (result.exceptionDetails) {
          const description =
            result.exceptionDetails.exception?.description ??
            result.exceptionDetails.text ??
            "Evaluation failed.";
          const cause = new Error(description);
          if (replMode === false && /SyntaxError/.test(description)) throw cause;
          throw new BrowserHostOperationError({
            tag: "BrowserAutomationExecutionError",
            message: description.split("\n")[0] ?? description,
          });
        }
        return result.result?.value ?? null;
      } finally {
        clearTimeout(timer);
      }
    };
    const work = evaluateExpression(false).catch((cause: unknown) => {
      if (
        cause instanceof Error &&
        /SyntaxError/.test(cause.message) &&
        /\bawait\b/.test(input.expression)
      ) {
        return evaluateExpression(true);
      }
      throw cause;
    });
    const value = await this.orDialog(work, () => {
      throw new BrowserHostControlInterrupted("dialogPending", "A browser dialog is pending.");
    });
    const serialized = JSON.stringify(value ?? null);
    if (serialized !== undefined && Buffer.byteLength(serialized) > MAX_EVALUATION_BYTES) {
      throw new BrowserHostOperationError({
        tag: "BrowserAutomationResultTooLargeError",
        message: `Browser automation evaluate produced a result larger than ${MAX_EVALUATION_BYTES} bytes.`,
        detail: { maximumBytes: MAX_EVALUATION_BYTES },
      });
    }
    this.touch();
    return value;
  }

  async waitFor(input: BrowserAutomationWaitForInput, timeoutMs: number): Promise<void> {
    const timeout = Math.min(input.timeoutMs ?? timeoutMs, 60_000);
    const deadline = browserNowMillis() + timeout;
    const selector = input.locator ?? input.selector;
    const locator = selector === undefined ? null : targetLocator(this.page, input);
    for (;;) {
      this.assertNotClosed();
      let ok = true;
      if (locator !== null) {
        ok = (await locator.count().catch(() => 0)) > 0;
      }
      if (ok && input.text !== undefined) {
        ok = await this.framesContainText(input.text).catch(() => false);
      }
      if (ok && input.urlIncludes !== undefined) {
        ok = this.page.url().includes(input.urlIncludes);
      }
      if (ok) return;
      if (browserNowMillis() >= deadline) {
        throw new BrowserHostOperationError({
          tag: "BrowserAutomationTimeoutError",
          message: `Waited ${timeout}ms without every condition holding.`,
          detail: { timeoutMs: timeout },
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  private async framesContainText(text: string): Promise<boolean> {
    for (const frame of this.page.frames()) {
      if (frame.isDetached()) continue;
      const found = await Promise.race([
        frame
          .evaluate((needle) => {
            const root = document.body || document.documentElement;
            return (root?.innerText ?? root?.textContent ?? "").includes(needle);
          }, text)
          .catch(() => false),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 500)),
      ]);
      if (found) return true;
    }
    return false;
  }

  async resize(input: BrowserAutomationResizeInput): Promise<BrowserAutomationResizeResult> {
    const setting = resolveViewportSetting(input);
    const size =
      setting._tag === "fill"
        ? { width: 1280, height: 800 }
        : { width: setting.width, height: setting.height };
    await this.page.setViewportSize(size);
    this.viewportSetting = setting;
    this.touch();
    return { tabId: this.tabId, setting, viewport: this.page.viewportSize() ?? size };
  }

  async setColorScheme(
    input: BrowserAutomationSetColorSchemeInput,
  ): Promise<{ tabId: BrowserTabId; colorScheme: BrowserAutomationColorScheme }> {
    const scheme = input.colorScheme;
    await this.page.emulateMedia({ colorScheme: scheme === "system" ? null : scheme });
    this.colorScheme = scheme;
    this.touch();
    return { tabId: this.tabId, colorScheme: scheme };
  }

  async resolveDialog(input: BrowserAutomationDialogInput): Promise<void> {
    this.assertNotClosed();
    const dialog = this.pendingDialog;
    if (!dialog) {
      throw new BrowserHostOperationError({
        tag: "BrowserAutomationExecutionError",
        message: "No dialog is pending.",
      });
    }
    if (
      dialog.authChallengeId !== input.authChallengeId ||
      (input.dialogId !== undefined && dialog.dialogId !== input.dialogId)
    ) {
      throw new BrowserHostOperationError({
        tag: "BrowserAutomationExecutionError",
        message: "The browser dialog has changed. Read its current status before responding.",
      });
    }
    if (dialog.type === "auth" && input.accept) {
      throw new BrowserHostControlInterrupted(
        "dialogPending",
        "Enter HTTP sign-in credentials in the Browser panel.",
      );
    }
    if (dialog.type === "auth") await dialog.dismiss();
    else if (input.accept) await dialog.accept(input.promptText);
    else await dialog.dismiss();
    if (this.pendingDialog === dialog) this.pendingDialog = null;
    invalidateRefs(this.page);
    this.touch();
  }

  private async stopRecordingState(
    recording: RecordingState,
    finalFrame: boolean,
  ): Promise<{ mimeType: string | null; count: number; bytes: number; tooLarge: boolean }> {
    recording.stopping = true;
    await recording.session.send("Page.stopScreencast").catch(() => undefined);
    if (finalFrame && !this.closing && !this.pendingDialog) {
      const viewport = this.page.viewportSize() ?? { width: 1280, height: 800 };
      const data = await captureViewport(this.cdp, {
        format: "jpeg",
        quality: RECORDING_SCREENCAST.quality,
      }).catch(() => undefined);
      if (data) {
        await recording.encoderPage
          .evaluate(
            ([frameData, width]) =>
              (
                globalThis as unknown as {
                  __t3Recorder: { frame(data: string, width: number): Promise<boolean> };
                }
              ).__t3Recorder.frame(frameData, width),
            [data, viewport.width] as const,
          )
          .catch(() => undefined);
      }
    }
    await Promise.all([...recording.framesInFlight]);
    if (recording.pendingFrame) {
      const pending = recording.pendingFrame;
      recording.pendingFrame = null;
      await recording.encoderPage
        .evaluate(
          ([frameData, width]) =>
            (
              globalThis as unknown as {
                __t3Recorder: { frame(data: string, width: number): Promise<boolean> };
              }
            ).__t3Recorder.frame(frameData, width),
          [pending.data, pending.width] as const,
        )
        .catch(() => undefined);
    }
    const stopped = (await recording.encoderPage.evaluate(() =>
      (
        globalThis as unknown as {
          __t3Recorder: {
            stop(): Promise<{
              mimeType: string | null;
              count: number;
              bytes: number;
              tooLarge: boolean;
            }>;
          };
        }
      ).__t3Recorder.stop(),
    )) as { mimeType: string | null; count: number; bytes: number; tooLarge: boolean };
    return stopped;
  }

  async startRecording(
    _timeoutMs: number,
  ): Promise<{ tabId: BrowserTabId; recording: boolean; startedAt: string | null }> {
    this.assertNoDialogPending();
    if (this.recording) {
      return { tabId: this.tabId, recording: true, startedAt: this.recording.startedAt };
    }
    const startedAt = browserNowIso();
    const encoderPage = await this.options.recordingEncoderPage();
    try {
      await encoderPage.evaluate(
        `${RECORDING_ENCODER.replace("__options__", JSON.stringify({ frameRate: RECORDING_FRAME_RATE, glideMs: RECORDING_CURSOR_GLIDE_MS, maxBytes: BROWSER_RECORDING_MAX_BYTES }))}`,
      );
      const session = await this.page.context().newCDPSession(this.page);
      const recording: RecordingState = {
        startedAt,
        encoderPage,
        session,
        framesInFlight: new Set(),
        pendingFrame: null,
        stopping: false,
        tooLarge: false,
      };
      const viewport = this.page.viewportSize() ?? { width: 1280, height: 800 };
      const first = await captureViewport(this.cdp, {
        format: "jpeg",
        quality: RECORDING_SCREENCAST.quality,
      }).catch(() => undefined);
      if (first) {
        await encoderPage
          .evaluate(
            ([frameData, width]) =>
              (
                globalThis as unknown as {
                  __t3Recorder: { frame(data: string, width: number): Promise<boolean> };
                }
              ).__t3Recorder.frame(frameData, width),
            [first, viewport.width] as const,
          )
          .catch(() => undefined);
      }
      session.on("Page.screencastFrame", (frame: any) => {
        void session
          .send("Page.screencastFrameAck", { sessionId: frame.sessionId })
          .catch(() => undefined);
        if (recording.stopping) return;
        recording.pendingFrame = { data: frame.data, width: viewport.width };
        if (recording.framesInFlight.size > 0) return;
        const deliver = (async () => {
          while (recording.pendingFrame) {
            const next = recording.pendingFrame;
            recording.pendingFrame = null;
            const accepted = await encoderPage
              .evaluate(
                ([frameData, width]) =>
                  (
                    globalThis as unknown as {
                      __t3Recorder: { frame(data: string, width: number): Promise<boolean> };
                    }
                  ).__t3Recorder.frame(frameData, width),
                [next.data, next.width] as const,
              )
              .catch(() => true);
            if (!accepted) {
              recording.tooLarge = true;
              recording.pendingFrame = null;
              await session.send("Page.stopScreencast").catch(() => undefined);
            }
          }
        })().finally(() => recording.framesInFlight.delete(deliver));
        recording.framesInFlight.add(deliver);
      });
      await session.send("Page.startScreencast", RECORDING_SCREENCAST);
      this.recording = recording;
      this.touch();
      return { tabId: this.tabId, recording: true, startedAt };
    } catch (cause) {
      await encoderPage.close().catch(() => undefined);
      throw cause;
    }
  }

  async stopRecording(timeoutMs: number): Promise<BrowserAutomationRecordingArtifact> {
    const recording = this.recording;
    if (!recording) {
      throw new BrowserHostOperationError({
        tag: "BrowserAutomationExecutionError",
        message: "No recording is active for this tab.",
      });
    }
    this.recording = null;
    let stopped: { mimeType: string | null; count: number; bytes: number; tooLarge: boolean };
    try {
      stopped = await Promise.race([
        this.stopRecordingState(recording, true),
        new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(
                new BrowserHostOperationError({
                  tag: "BrowserAutomationTimeoutError",
                  message: "Recording stop timed out.",
                  detail: { timeoutMs: Math.min(timeoutMs, 120_000) },
                }),
              ),
            Math.min(timeoutMs, 120_000),
          ),
        ),
      ]);
    } catch (cause) {
      await recording.encoderPage.close().catch(() => undefined);
      await recording.session.detach().catch(() => undefined);
      throw cause;
    } finally {
      await recording.session.detach().catch(() => undefined);
    }
    try {
      if (stopped.bytes > BROWSER_RECORDING_MAX_BYTES || stopped.tooLarge || recording.tooLarge) {
        throw new BrowserHostOperationError({
          tag: "BrowserAutomationRecordingTooLargeError",
          message: "The recording exceeds 50 MiB. Make a shorter recording.",
          detail: { cause: { chatId: this.chatId, maximumBytes: BROWSER_RECORDING_MAX_BYTES } },
        });
      }
      if (!stopped.mimeType || stopped.count === 0 || stopped.bytes === 0) {
        throw new BrowserHostOperationError({
          tag: "BrowserAutomationExecutionError",
          message: "The recording captured no frames.",
        });
      }
      const chunks: Buffer[] = [];
      for (let index = 0; index < stopped.count; index += 1) {
        const base64 = (await recording.encoderPage.evaluate(
          (chunkIndex) =>
            (
              globalThis as unknown as { __t3Recorder: { chunk(index: number): Promise<string> } }
            ).__t3Recorder.chunk(chunkIndex),
          index,
        )) as string;
        chunks.push(Buffer.from(base64, "base64"));
      }
      const data = Buffer.concat(chunks);
      if (data.length > BROWSER_RECORDING_MAX_BYTES) {
        throw new BrowserHostOperationError({
          tag: "BrowserAutomationRecordingTooLargeError",
          message: "The recording exceeds 50 MiB. Make a shorter recording.",
          detail: { cause: { chatId: this.chatId, maximumBytes: BROWSER_RECORDING_MAX_BYTES } },
        });
      }
      const mimeType = stopped.mimeType.split(";")[0]!;
      const extension = mimeType === "video/mp4" ? "mp4" : "webm";
      const id = `rec_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      await mkdir(this.options.recordingsDir, { recursive: true, mode: 0o700 });
      const path = join(this.options.recordingsDir, `${id}.${extension}`);
      await writeFile(path, data, { mode: 0o600 });
      const createdAt = browserNowIso();
      this.touch();
      return {
        id,
        tabId: this.tabId,
        path,
        mimeType,
        sizeBytes: data.length,
        createdAt,
      };
    } finally {
      await recording.encoderPage.close().catch(() => undefined);
    }
  }

  hasRecording(): boolean {
    return this.recording !== null;
  }

  async close() {
    if (this.closing) return;
    this.closing = true;
    if (this.pendingDialog) {
      await this.pendingDialog.dismiss().catch(() => undefined);
      this.pendingDialog = null;
    }
    if (this.recording) {
      const recording = this.recording;
      this.recording = null;
      await recording.session.send("Page.stopScreencast").catch(() => undefined);
      await recording.encoderPage.close().catch(() => undefined);
      await recording.session.detach().catch(() => undefined);
    }
    await this.page.close().catch(() => undefined);
    await this.cdp.detach().catch(() => undefined);
    if (this.isolatedContext) await this.options.closeContext().catch(() => undefined);
    await rm(join(this.options.downloadsDir, this.tabId), { recursive: true, force: true }).catch(
      () => undefined,
    );
    this.options.onClosed(this);
  }

  tabSummary() {
    return {
      tabId: this.tabId,
      url: withoutDataPayload(this.lastUrl).slice(0, 2048),
      openerTabId: this.openerTabId,
      owner: this.agentSessionId === null ? ("unclaimed" as const) : ("agent" as const),
      visible: false,
      profileId: this.profileId,
      agentSessionId: this.agentSessionId,
      generation: this.generation,
      serverEpoch: this.serverEpoch,
      ...(this.isolationKey ? { isolationKey: this.isolationKey } : {}),
    };
  }
}
