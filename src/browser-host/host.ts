import { mkdir, rm } from "node:fs/promises";
import { browserNowIso } from "./clock.ts";
import { join } from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import {
  BROWSER_AUTOMATION_SERVER_OPERATIONS,
  browserAutomationClickInputSchema,
  browserAutomationDialogInputSchema,
  browserAutomationDragInputSchema,
  browserAutomationEvaluateInputSchema,
  browserAutomationHoverInputSchema,
  browserAutomationNavigateInputSchema,
  browserAutomationOpenInputSchema,
  browserAutomationRecordingStatusSchema,
  browserAutomationResizeInputSchema,
  browserAutomationScrollInputSchema,
  browserAutomationSelectInputSchema,
  browserAutomationSetColorSchemeInputSchema,
  browserAutomationSnapshotInputSchema,
  browserAutomationTabTargetInputSchema,
  browserAutomationTypeInputSchema,
  browserAutomationUploadInputSchema,
  browserAutomationWaitForInputSchema,
  browserAutomationPressInputSchema,
  type BrowserAutomationOperation,
  type BrowserAutomationRequest,
  type BrowserAutomationStatus,
} from "../contracts/browser-automation.ts";
import {
  BROWSER_HOST_PROTOCOL_VERSION,
  type BrowserHostArch,
  type BrowserHostHello,
  type BrowserHostPlatform,
  type BrowserHostSetup,
} from "../contracts/browser-host.ts";
import {
  DEFAULT_BROWSER_PROFILE_ID,
  INCOGNITO_BROWSER_PROFILE_ID,
  findBrowserProfile,
  resolveBrowserProfiles,
  type BrowserProfile,
} from "../contracts/browser.ts";
import { ID_PREFIXES, newId } from "../contracts/ids.ts";
import { normalizeBrowserUrl, isBrowserUrlNormalizationError } from "../domain/browser-url.ts";
import type { BrowserHostConfig } from "./config.ts";
import { BrowserHostContexts, grantPreviewPermissions, tryPresentAsChrome } from "./contexts.ts";
import {
  BROWSER_SETUP_COMMAND,
  diagnoseLaunchFailure,
  missingLibraries,
  sandboxBlocked,
} from "./diagnostics.ts";
import {
  BrowserHostControlInterrupted,
  BrowserHostOperationError,
  toHostOperationError,
} from "./errors.ts";
import { AGENT_TAB_LIMIT, SERVER_TAB_LIMIT } from "./limits.ts";
import { BrowserTab } from "./page.ts";
import {
  BROWSER_VERSION,
  browserRelease,
  installPinnedBrowser,
  isExecutableFile,
  pinnedBrowserExecutable,
} from "./release.ts";

const INPUTS: Record<BrowserAutomationOperation, { parse(value: unknown): unknown }> = {
  status: browserAutomationTabTargetInputSchema,
  open: browserAutomationOpenInputSchema,
  navigate: browserAutomationNavigateInputSchema,
  snapshot: browserAutomationSnapshotInputSchema,
  click: browserAutomationClickInputSchema,
  type: browserAutomationTypeInputSchema,
  press: browserAutomationPressInputSchema,
  scroll: browserAutomationScrollInputSchema,
  evaluate: browserAutomationEvaluateInputSchema,
  waitFor: browserAutomationWaitForInputSchema,
  recordingStart: browserAutomationTabTargetInputSchema,
  recordingStop: browserAutomationTabTargetInputSchema,
  resize: browserAutomationResizeInputSchema,
  setColorScheme: browserAutomationSetColorSchemeInputSchema,
  dialog: browserAutomationDialogInputSchema,
  close: browserAutomationTabTargetInputSchema,
  upload: browserAutomationUploadInputSchema,
  hover: browserAutomationHoverInputSchema,
  select: browserAutomationSelectInputSchema,
  drag: browserAutomationDragInputSchema,
};

export interface BrowserHostLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export const stderrLogger: BrowserHostLogger = {
  info(event, fields) {
    process.stderr.write(
      `${JSON.stringify({ at: browserNowIso(), level: "info", event, ...fields })}\n`,
    );
  },
  warn(event, fields) {
    process.stderr.write(
      `${JSON.stringify({ at: browserNowIso(), level: "warn", event, ...fields })}\n`,
    );
  },
  error(event, fields) {
    process.stderr.write(
      `${JSON.stringify({ at: browserNowIso(), level: "error", event, ...fields })}\n`,
    );
  },
};

export interface BrowserHostStartResult {
  readonly hello: BrowserHostHello;
  readonly setup?: BrowserHostSetup;
  readonly supportedOperations: ReadonlyArray<BrowserAutomationOperation>;
  readonly setupExit: boolean;
}

function hostPlatform(platform: NodeJS.Platform): BrowserHostPlatform {
  if (platform === "darwin" || platform === "linux" || platform === "win32") return platform;
  throw new Error(`Unsupported browser host platform: ${platform}`);
}

function hostArch(arch: NodeJS.Architecture): BrowserHostArch {
  if (arch === "arm64" || arch === "x64") return arch;
  if (arch === "ia32") return "x64";
  throw new Error(`Unsupported browser host architecture: ${arch}`);
}

interface OpenTabDetails {
  readonly context: BrowserContext;
  readonly page: Page;
}

export class BrowserHost {
  readonly config: BrowserHostConfig;
  private readonly contexts: BrowserHostContexts;
  private readonly tabs = new Map<string, BrowserTab>();
  private readonly profiles: ReadonlyArray<BrowserProfile>;
  private readonly logger: BrowserHostLogger;
  private readonly tabsDir: string;
  private readonly downloadsDir: string;
  private readonly recordingsDir: string;
  private readonly profilesDir: string;
  private supportedOperations: BrowserAutomationOperation[] = [
    ...BROWSER_AUTOMATION_SERVER_OPERATIONS,
  ];
  private startupError: BrowserHostOperationError | undefined;
  private started = false;
  private closing = false;
  private closed = false;
  private executable: string | null = null;
  private openingTabs = 0;
  private readonly openingByAgent = new Map<string, number>();

  constructor(options: {
    readonly config: BrowserHostConfig;
    readonly profiles?: ReadonlyArray<BrowserProfile>;
    readonly logger?: BrowserHostLogger;
    readonly contexts?: BrowserHostContexts;
  }) {
    this.config = options.config;
    this.logger = options.logger ?? stderrLogger;
    this.profiles = resolveBrowserProfiles(options.profiles ?? []);
    this.profilesDir = join(this.config.runtimeRoot, "profiles");
    this.downloadsDir = join(this.config.runtimeRoot, "downloads");
    this.recordingsDir = join(this.config.runtimeRoot, "recordings");
    this.tabsDir = join(this.config.runtimeRoot, "tabs");
    this.contexts =
      options.contexts ??
      new BrowserHostContexts({
        profilesDir: this.profilesDir,
        executable: async () => {
          if (this.executable === null)
            throw new BrowserHostOperationError({
              tag: "BrowserAutomationUnavailableError",
              message: "The browser executable is not installed.",
            });
          return this.executable;
        },
        sandboxDisabled: this.config.sandboxDisabled,
        chromeVersion: BROWSER_VERSION,
        idleBrowserMs: 120_000,
      });
  }

  private async resolveExecutable(): Promise<string> {
    if (this.executable !== null) return this.executable;
    if (this.config.executablePath !== null) {
      if (!(await isExecutableFile(this.config.executablePath))) {
        throw new BrowserHostOperationError({
          tag: "BrowserAutomationUnavailableError",
          message: `The configured browser executable is missing or not executable: ${this.config.executablePath}`,
          detail: { reason: "not_installed" },
        });
      }
      this.executable = this.config.executablePath;
      return this.executable;
    }
    const release = browserRelease();
    if (release === null) {
      throw new BrowserHostOperationError({
        tag: "BrowserAutomationUnavailableError",
        message: `Sprout's headless browser is not available on ${process.platform}-${process.arch}.`,
        detail: { reason: "unsupported_platform" },
      });
    }
    const pinned = pinnedBrowserExecutable(this.config.runtimeRoot, release);
    if (await isExecutableFile(pinned)) {
      this.executable = pinned;
      return pinned;
    }
    if (!this.config.autoInstall) {
      throw new BrowserHostOperationError({
        tag: "BrowserAutomationUnavailableError",
        message:
          "Sprout's pinned headless browser is not installed. Run `sprout-worker browser setup`.",
        detail: { reason: "not_installed" },
      });
    }
    try {
      this.logger.info("browser_host.installing", {
        version: release.version,
        platform: release.platform,
      });
      this.executable = await installPinnedBrowser({
        runtimeRoot: this.config.runtimeRoot,
        release,
      });
      return this.executable;
    } catch (cause) {
      throw new BrowserHostOperationError({
        tag: "BrowserAutomationUnavailableError",
        message: cause instanceof Error ? cause.message : String(cause),
        detail: { reason: "install_failed" },
        cause,
      });
    }
  }

  async start(): Promise<BrowserHostStartResult> {
    if (this.started) throw new Error("The browser host is already started.");
    this.started = true;
    await mkdir(this.profilesDir, { recursive: true, mode: 0o700 });
    await mkdir(this.downloadsDir, { recursive: true, mode: 0o700 });
    await mkdir(this.recordingsDir, { recursive: true, mode: 0o700 });
    await mkdir(this.tabsDir, { recursive: true, mode: 0o700 });
    await Promise.all([
      rm(this.downloadsDir, { recursive: true, force: true }).catch(() => undefined),
      rm(this.recordingsDir, { recursive: true, force: true }).catch(() => undefined),
    ]);
    await Promise.all([
      mkdir(this.downloadsDir, { recursive: true, mode: 0o700 }),
      mkdir(this.recordingsDir, { recursive: true, mode: 0o700 }),
    ]);

    let setup: BrowserHostSetup | undefined;
    let setupExit = false;
    try {
      const executable = await this.resolveExecutable();
      const platform = process.platform;
      const uid = process.getuid?.();
      if (uid === 0 && !this.config.sandboxDisabled) {
        const diagnostic = diagnoseLaunchFailure({
          executable,
          output: "Running as root without --no-sandbox",
          setupCommand: BROWSER_SETUP_COMMAND,
          uid,
          platform,
        });
        this.startupError = new BrowserHostOperationError({
          tag: "BrowserAutomationUnavailableError",
          message: diagnostic?.message ?? "Chrome's sandbox cannot start as root.",
          detail: { reason: "sandbox_unavailable", setup: diagnostic },
        });
      } else if (platform === "linux" && !this.config.sandboxDisabled && sandboxBlocked()) {
        setup = { need: "sandbox", command: BROWSER_SETUP_COMMAND };
        setupExit = true;
      } else if (platform === "linux") {
        const libraries = await missingLibraries(executable);
        if (libraries.length > 0) {
          const diagnostic = diagnoseLaunchFailure({
            executable,
            output: "",
            setupCommand: BROWSER_SETUP_COMMAND,
            uid,
            platform,
            libraries,
          });
          this.logger.warn("browser_host.missing_libraries", { libraries });
          setup = {
            need: "libraries",
            command:
              diagnostic && "setupCommand" in diagnostic
                ? diagnostic.setupCommand
                : BROWSER_SETUP_COMMAND,
          };
          setupExit = true;
        }
      }
    } catch (cause) {
      if (cause instanceof BrowserHostOperationError) {
        this.startupError = cause;
        this.logger.error("browser_host.startup_failed", {
          message: cause.message,
          detail: cause.detail,
        });
      } else {
        this.startupError = toHostOperationError(cause, { operation: "status" });
        this.logger.error("browser_host.startup_failed", { message: this.startupError.message });
      }
    }

    const hello: BrowserHostHello = {
      protocolVersion: BROWSER_HOST_PROTOCOL_VERSION,
      environmentId: this.config.environmentId as BrowserHostHello["environmentId"],
      hostVersion: this.config.hostVersion,
      browserVersion: BROWSER_VERSION,
      platform: hostPlatform(process.platform),
      arch: hostArch(process.arch),
      ...(this.config.serverEpoch ? { serverEpoch: this.config.serverEpoch } : {}),
      supportedOperations: [...this.supportedOperations],
    };
    return {
      hello,
      ...(setup ? { setup } : {}),
      supportedOperations: [...this.supportedOperations],
      setupExit,
    };
  }

  private profilesStatus(): NonNullable<BrowserAutomationStatus["profiles"]> {
    return this.profiles.map((profile) => ({
      id: profile.id,
      name: profile.name,
      ...(profile.kind === "incognito" ? { incognito: true } : {}),
    }));
  }

  private tabSummaries(request: BrowserAutomationRequest) {
    return [...this.tabs.values()]
      .filter((tab) => tab.environmentId === request.environmentId && tab.chatId === request.chatId)
      .map((tab) => {
        const summary = tab.tabSummary();
        return {
          ...summary,
          ownedByCaller: tab.agentSessionId === request.agentSessionId,
        };
      });
  }

  private statusForTab(
    tab: BrowserTab,
    agentSessionId: string | null,
  ): Promise<BrowserAutomationStatus> {
    return tab.status({
      agentSessionId,
      tabs: [...this.tabs.values()]
        .filter(
          (candidate) =>
            candidate.environmentId === tab.environmentId && candidate.chatId === tab.chatId,
        )
        .map((candidate) => candidate.tabSummary()),
      profiles: this.profilesStatus(),
      defaultProfileId: DEFAULT_BROWSER_PROFILE_ID,
    });
  }

  private latestTab(
    request: BrowserAutomationRequest,
    options: { readonly ownedOnly?: boolean } = {},
  ): BrowserTab | undefined {
    const candidates = [...this.tabs.values()]
      .filter(
        (tab) =>
          tab.environmentId === request.environmentId &&
          tab.chatId === request.chatId &&
          (!options.ownedOnly || tab.agentSessionId === request.agentSessionId),
      )
      .filter((tab) => !tab.page.isClosed())
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    return candidates[0];
  }

  private requireTab(
    request: BrowserAutomationRequest,
    options: { readonly explicitOnly?: boolean } = {},
  ): BrowserTab {
    if (request.tabId !== undefined) {
      const tab = this.tabs.get(request.tabId);
      if (!tab || tab.environmentId !== request.environmentId || tab.chatId !== request.chatId) {
        throw new BrowserHostOperationError({
          tag: "BrowserAutomationTabNotFoundError",
          message: request.tabId
            ? `Browser tab ${request.tabId} was not found for ${request.operation}.`
            : `No active browser tab was found for ${request.operation}.`,
          detail: { tabId: request.tabId },
        });
      }
      return tab;
    }
    const owned = [...this.tabs.values()]
      .filter(
        (tab) =>
          tab.environmentId === request.environmentId &&
          tab.chatId === request.chatId &&
          tab.agentSessionId === request.agentSessionId &&
          !tab.page.isClosed(),
      )
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    if (owned.length > 1) {
      throw new BrowserHostControlInterrupted(
        "tabRequired",
        "Multiple browser tabs belong to this session. Pass a tabId from browser_open or browser_status tabs.",
      );
    }
    const tab = owned[0] ?? (options.explicitOnly ? undefined : this.latestTab(request));
    if (!tab) {
      throw new BrowserHostOperationError({
        tag: "BrowserAutomationTabNotFoundError",
        message: `No active browser tab was found for ${request.operation}. Call browser_open first.`,
      });
    }
    return tab;
  }

  private validateInput(operation: BrowserAutomationOperation, input: unknown): any {
    const schema = INPUTS[operation];
    const parsed = schema.parse(input);
    return parsed;
  }

  async handle(request: BrowserAutomationRequest): Promise<unknown> {
    if (this.closing || this.closed) {
      throw new BrowserHostOperationError({
        tag: "BrowserAutomationUnavailableError",
        message: "The browser host is shutting down.",
      });
    }
    if (request.environmentId !== this.config.environmentId) {
      throw new BrowserHostOperationError({
        tag: "BrowserAutomationExecutionError",
        message: "The request environment does not belong to this browser host.",
      });
    }
    if (this.startupError) throw this.startupError;
    let input: any;
    try {
      input = this.validateInput(request.operation, request.input);
    } catch (cause) {
      throw new BrowserHostOperationError({
        tag: "BrowserAutomationExecutionError",
        message: `Invalid input for ${request.operation}: ${cause instanceof Error ? cause.message : String(cause)}`,
        detail: { operation: request.operation },
        cause,
      });
    }
    const timeoutMs = request.timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new BrowserHostOperationError({
              tag: "BrowserAutomationTimeoutError",
              message: `Browser automation ${request.operation} timed out after ${timeoutMs}ms.`,
              detail: { timeoutMs },
            }),
          ),
        timeoutMs,
      );
    });
    try {
      return await Promise.race([this.dispatch(request, input, timeoutMs), expired]);
    } catch (cause) {
      throw toHostOperationError(cause, {
        operation: request.operation,
        timeoutMs,
        ...this.selectorContext(input),
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private selectorContext(input: any): {
    selectorKind?: "locator" | "selector";
    selectorLength?: number;
  } {
    if (input?.locator !== undefined)
      return { selectorKind: "locator", selectorLength: String(input.locator).length };
    if (input?.selector !== undefined)
      return { selectorKind: "selector", selectorLength: String(input.selector).length };
    return {};
  }

  private async dispatch(
    request: BrowserAutomationRequest,
    input: any,
    timeoutMs: number,
  ): Promise<unknown> {
    const action = (tab: BrowserTab, name: string, fn: () => Promise<unknown>, owns = true) => {
      tab.assertOwnedBy(request.agentSessionId, owns);
      if (name !== "status" && name !== "snapshot" && name !== "waitFor" && name !== "dialog")
        tab.assertNoDialogPending();
      const event = tab.recordAction(name);
      return fn().then(
        (result) => {
          event.finish("succeeded");
          return result;
        },
        (cause: unknown) => {
          if (cause instanceof BrowserHostControlInterrupted)
            event.finish("interrupted", cause.message);
          else event.finish("failed", cause instanceof Error ? cause.message : String(cause));
          throw cause;
        },
      );
    };

    switch (request.operation) {
      case "status": {
        const tab =
          request.tabId !== undefined
            ? this.requireTab(request, { explicitOnly: true })
            : this.latestTab(request);
        if (!tab) {
          return {
            environmentId: request.environmentId,
            chatId: request.chatId,
            agentSessionId: request.agentSessionId,
            serverEpoch: request.serverEpoch,
            available: true,
            visible: false,
            tabId: null,
            url: null,
            title: null,
            loading: false,
            tabs: this.tabSummaries(request),
            profiles: this.profilesStatus(),
            defaultProfileId: DEFAULT_BROWSER_PROFILE_ID,
          } satisfies BrowserAutomationStatus;
        }
        return this.statusForTab(tab, request.agentSessionId);
      }
      case "open": {
        const reuse = input.reuseExistingTab ?? true;
        if (
          request.tabId !== undefined &&
          input.tabId !== undefined &&
          request.tabId !== input.tabId
        ) {
          throw new BrowserHostOperationError({
            tag: "BrowserAutomationExecutionError",
            message: "The open request has conflicting tabId values.",
          });
        }
        const explicitTabId = input.tabId ?? request.tabId;
        let existing: BrowserTab | undefined;
        if (explicitTabId !== undefined) {
          existing = this.requireTab({ ...request, tabId: explicitTabId }, { explicitOnly: true });
        } else if (reuse) {
          existing = this.latestTab({ ...request, tabId: undefined }, { ownedOnly: true });
        }
        if (existing) {
          existing.assertOwnedBy(request.agentSessionId, true);
          existing.assertNoDialogPending();
          if (input.url !== undefined) {
            await action(existing, "open", async () => {
              const url = this.resolveUrl(input.url);
              await existing!.navigate({ url, readiness: "load", timeoutMs }, timeoutMs);
              return undefined;
            });
          }
          return this.statusForTab(existing, request.agentSessionId);
        }
        if (
          input.profileId !== undefined &&
          findBrowserProfile(this.profiles, input.profileId) === undefined
        ) {
          throw new BrowserHostOperationError({
            tag: "BrowserAutomationExecutionError",
            message: `Unknown browser profile: ${input.profileId}`,
          });
        }
        this.assertOpenSlot(request);
        this.openingTabs += 1;
        this.openingByAgent.set(
          request.agentSessionId,
          (this.openingByAgent.get(request.agentSessionId) ?? 0) + 1,
        );
        const releaseSlot = () => {
          this.openingTabs -= 1;
          const remaining = (this.openingByAgent.get(request.agentSessionId) ?? 0) - 1;
          if (remaining <= 0) this.openingByAgent.delete(request.agentSessionId);
          else this.openingByAgent.set(request.agentSessionId, remaining);
        };
        const profileId = input.profileId ?? DEFAULT_BROWSER_PROFILE_ID;
        const isolatedContext =
          input.profileId === undefined || profileId === INCOGNITO_BROWSER_PROFILE_ID;
        const tabId = newId(ID_PREFIXES.browserTab);
        let details: OpenTabDetails & { readonly cdp: import("playwright-core").CDPSession };
        try {
          details = await this.openPage(
            request,
            isolatedContext ? tabId : undefined,
            profileId,
          );
        } catch (cause) {
          releaseSlot();
          throw cause;
        }
        const tab = new BrowserTab({
          context: {
            environmentId: request.environmentId,
            chatId: request.chatId,
            tabId,
            agentSessionId: request.agentSessionId,
            generation: request.generation,
            serverEpoch: request.serverEpoch,
          },
          page: details.page,
          cdp: details.cdp,
          profileId,
          ...(isolatedContext ? { isolationKey: tabId } : {}),
          isolatedContext,
          downloadsDir: this.downloadsDir,
          recordingsDir: this.recordingsDir,
          closeContext: async () => {
            await details.context.close().catch(() => undefined);
          },
          onClosed: (closedTab) => this.removeTab(closedTab),
          recordingEncoderPage: () => this.contexts.recordingEncoderPage(),
          onPopup: async (popup, openerTabId) => this.adoptPopup(request, popup, openerTabId),
        });
        try {
          if (input.url !== undefined) {
            await action(tab, "open", async () => {
              const url = this.resolveUrl(input.url);
              await tab.navigate({ url, readiness: "load", timeoutMs }, timeoutMs);
            });
          }
          tab.assertOwnedBy(request.agentSessionId, true);
          this.tabs.set(tabId, tab);
        } catch (cause) {
          await tab.close().catch(() => undefined);
          throw cause;
        } finally {
          releaseSlot();
        }
        this.logger.info("browser_host.tab_opened", { tabId, profileId, isolatedContext });
        return this.statusForTab(tab, request.agentSessionId);
      }
      case "navigate": {
        const tab = this.requireTab(request);
        await action(tab, "navigate", () => tab.navigate(input, timeoutMs));
        return this.statusForTab(tab, request.agentSessionId);
      }
      case "snapshot": {
        const tab = this.requireTab(request);
        return action(tab, "snapshot", () => tab.snapshot(input, timeoutMs), false);
      }
      case "resize": {
        const tab = this.requireTab(request);
        return action(tab, "resize", () => tab.resize(input));
      }
      case "setColorScheme": {
        const tab = this.requireTab(request);
        return action(tab, "setColorScheme", () => tab.setColorScheme(input));
      }
      case "click": {
        const tab = this.requireTab(request);
        return action(tab, "click", () => tab.click(input, timeoutMs));
      }
      case "hover": {
        const tab = this.requireTab(request);
        return action(tab, "hover", () => tab.hover(input, timeoutMs));
      }
      case "type": {
        const tab = this.requireTab(request);
        return action(tab, "type", () => tab.type(input, timeoutMs));
      }
      case "press": {
        const tab = this.requireTab(request);
        return action(tab, "press", () => tab.press(input, timeoutMs));
      }
      case "scroll": {
        const tab = this.requireTab(request);
        return action(tab, "scroll", () => tab.scroll(input));
      }
      case "select": {
        const tab = this.requireTab(request);
        return action(tab, "select", () => tab.select(input, timeoutMs));
      }
      case "drag": {
        const tab = this.requireTab(request);
        return action(tab, "drag", () => tab.drag(input, timeoutMs));
      }
      case "upload": {
        const tab = this.requireTab(request);
        return action(tab, "upload", () => tab.upload(input, timeoutMs));
      }
      case "evaluate": {
        const tab = this.requireTab(request);
        return action(tab, "evaluate", () => tab.evaluate(input, timeoutMs));
      }
      case "waitFor": {
        const tab = this.requireTab(request);
        return action(tab, "waitFor", () => tab.waitFor(input, timeoutMs), false);
      }
      case "dialog": {
        const tab = this.requireTab(request);
        await action(tab, "dialog", () => tab.resolveDialog(input));
        return this.statusForTab(tab, request.agentSessionId);
      }
      case "close": {
        const tab = this.requireTab(request);
        tab.assertOwnedBy(request.agentSessionId, true);
        const event = tab.recordAction("close");
        await tab.close().catch((cause: unknown) => {
          event.finish("failed", cause instanceof Error ? cause.message : String(cause));
          throw cause;
        });
        event.finish("succeeded");
        this.removeTab(tab);
        return null;
      }
      case "recordingStart": {
        const tab = this.requireTab(request);
        const result = await action(tab, "recordingStart", () => tab.startRecording(timeoutMs));
        return browserAutomationRecordingStatusSchema.parse(result);
      }
      case "recordingStop": {
        let tab: BrowserTab | undefined;
        if (request.tabId !== undefined) tab = this.requireTab(request);
        else {
          tab = [...this.tabs.values()].find(
            (candidate) =>
              candidate.environmentId === request.environmentId &&
              candidate.chatId === request.chatId &&
              candidate.agentSessionId === request.agentSessionId &&
              candidate.hasRecording(),
          );
          if (!tab) {
            throw new BrowserHostOperationError({
              tag: "BrowserAutomationExecutionError",
              message: "No recording is active for this tab.",
            });
          }
        }
        return action(tab, "recordingStop", () => tab.stopRecording(timeoutMs));
      }
      default:
        throw new BrowserHostOperationError({
          tag: "BrowserAutomationExecutionError",
          message: `Unsupported browser operation: ${request.operation satisfies never}`,
        });
    }
  }

  private resolveUrl(raw: string): string {
    try {
      return normalizeBrowserUrl(raw);
    } catch (cause) {
      if (isBrowserUrlNormalizationError(cause)) {
        throw new BrowserHostOperationError({
          tag: "BrowserAutomationExecutionError",
          message: cause.message,
        });
      }
      throw cause;
    }
  }

  private async openPage(
    _request: BrowserAutomationRequest,
    isolationKey: string | undefined,
    profileId: string,
  ): Promise<OpenTabDetails & { readonly cdp: import("playwright-core").CDPSession }> {
    const context = await this.contexts.contextFor(profileId, isolationKey);
    try {
      const page = await context.newPage();
      await grantPreviewPermissions(context, page).catch(() => undefined);
      const cdp = await context.newCDPSession(page);
      await tryPresentAsChrome(cdp, { platform: process.platform, arch: process.arch });
      return { context, page, cdp };
    } catch (cause) {
      if (isolationKey !== undefined) await context.close().catch(() => undefined);
      const diagnostic = this.contexts.diagnostic;
      if (diagnostic) {
        throw new BrowserHostOperationError({
          tag: "BrowserAutomationUnavailableError",
          message: diagnostic.message,
          detail: { reason: diagnostic._tag, setup: diagnostic },
          cause,
        });
      }
      throw cause;
    }
  }

  private assertOpenSlot(request: BrowserAutomationRequest) {
    const agentCount = [...this.tabs.values()].filter(
      (tab) =>
        tab.environmentId === request.environmentId &&
        tab.chatId === request.chatId &&
        tab.agentSessionId === request.agentSessionId,
    ).length;
    const openingForAgent = this.openingByAgent.get(request.agentSessionId) ?? 0;
    if (
      agentCount + openingForAgent >= AGENT_TAB_LIMIT ||
      this.tabs.size + this.openingTabs >= SERVER_TAB_LIMIT
    ) {
      throw new BrowserHostControlInterrupted(
        "tabLimit",
        "Too many server browser tabs are open. Close one with browser_close, or reuse a tabId from browser_status tabs.",
      );
    }
  }

  private async adoptPopup(
    request: BrowserAutomationRequest,
    popup: Page,
    openerTabId: string,
  ): Promise<void> {
    if (this.closing) {
      await popup.close().catch(() => undefined);
      return;
    }
    const opener = this.tabs.get(openerTabId);
    if (!opener || !opener.agentSessionId) {
      await popup.close().catch(() => undefined);
      return;
    }
    const agentCount = [...this.tabs.values()].filter(
      (tab) =>
        tab.environmentId === opener.environmentId &&
        tab.chatId === opener.chatId &&
        tab.agentSessionId === opener.agentSessionId,
    ).length;
    if (agentCount >= AGENT_TAB_LIMIT || this.tabs.size >= SERVER_TAB_LIMIT) {
      await popup.close().catch(() => undefined);
      return;
    }
    const context = popup.context();
    const cdp = await context.newCDPSession(popup);
    const tabId = newId(ID_PREFIXES.browserTab);
    const tab = new BrowserTab({
      context: {
        environmentId: request.environmentId,
        chatId: request.chatId,
        tabId,
        agentSessionId: opener.agentSessionId,
        generation: opener.generation,
        serverEpoch: opener.serverEpoch,
      },
      page: popup,
      cdp,
      profileId: opener.profileId,
      isolatedContext: false,
      openerTabId: opener.tabId,
      downloadsDir: this.downloadsDir,
      recordingsDir: this.recordingsDir,
      closeContext: async () => undefined,
      onClosed: (closedTab) => this.removeTab(closedTab),
      recordingEncoderPage: () => this.contexts.recordingEncoderPage(),
    });
    this.tabs.set(tabId, tab);
  }

  private removeTab(tab: BrowserTab) {
    if (this.tabs.get(tab.tabId) === tab) this.tabs.delete(tab.tabId);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closing = true;
    const tabs = [...this.tabs.values()];
    await Promise.allSettled(tabs.map((tab) => tab.close()));
    this.tabs.clear();
    await this.contexts.close().catch(() => undefined);
    await Promise.all([
      rm(this.downloadsDir, { recursive: true, force: true }).catch(() => undefined),
      rm(this.recordingsDir, { recursive: true, force: true }).catch(() => undefined),
    ]);
    this.closed = true;
    this.closing = false;
  }
}
