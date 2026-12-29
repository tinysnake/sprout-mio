import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserType,
  type CDPSession,
  type Page,
} from "playwright-core";
import { INCOGNITO_BROWSER_PROFILE_ID } from "../contracts/browser.ts";
import { BROWSER_VERSION } from "./release.ts";
import { diagnoseLaunchFailure, type BrowserHostDiagnosticError } from "./diagnostics.ts";
import { BrowserHostOperationError } from "./errors.ts";

const BADGE_STUB = `if (typeof WorkerNavigator === "function") for (const name of ["setAppBadge", "clearAppBadge"]) WorkerNavigator.prototype[name] = () => Promise.resolve();`;

interface CdpSession {
  send(method: string, params?: object): Promise<unknown>;
  createChildSession(...args: ReadonlyArray<unknown>): CdpSession;
}

type Launcher = Pick<BrowserType, "launch" | "launchPersistentContext">;

const implOf = <Impl>(client: Browser | BrowserContext | Page | Launcher) => {
  const { _connection: connection } = client as unknown as {
    readonly _connection?: { readonly toImpl?: (client: unknown) => Impl | undefined };
  };
  return connection?.toImpl?.(client);
};

const stubWorkerBadges = (client: Browser | BrowserContext) => {
  const impl = implOf<{
    readonly _session?: CdpSession;
    readonly _browser?: { readonly _session?: CdpSession };
  }>(client);
  const root = impl?._browser?._session ?? impl?._session;
  if (!root) return;
  const createChildSession = root.createChildSession.bind(root);
  root.createChildSession = (...args) => {
    const session = createChildSession(...args);
    const send = session.send.bind(session);
    session.send = (method, params) => {
      if (method === "Runtime.runIfWaitingForDebugger") {
        void send("Runtime.evaluate", { expression: BADGE_STUB }).catch(() => undefined);
      }
      return send(method, params);
    };
    return session;
  };
};

const wasmTrapArgs = async (launcher: Launcher) => {
  const defaults = await implOf<{
    defaultArgs?(options: object, isPersistent: boolean, userDataDir: string): Promise<string[]>;
  }>(launcher)?.defaultArgs?.({}, false, "");
  const disabled = defaults?.find((arg) => arg.startsWith("--disable-features="));
  return disabled ? { disabled, args: [`${disabled},WebAssemblyTrapHandler`] } : undefined;
};

const UA_SYSTEMS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "Macintosh; Intel Mac OS X 10_15_7",
  linux: "X11; Linux x86_64",
  win32: "Windows NT 10.0; Win64; x64",
};
const UA_PLATFORMS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "macOS",
  linux: "Linux",
  win32: "Windows",
};

const chromeToken = (major: string) => `Chrome/${major}.0.0.0`;

export function chromeUserAgent(
  version: string = BROWSER_VERSION,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const major = /^\d+/.exec(version)?.[0];
  const system = UA_SYSTEMS[platform];
  return major && system
    ? `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) ${chromeToken(major)} Safari/537.36`
    : null;
}

function chromeIdentity(
  browser: { readonly product: string; readonly userAgent: string },
  host: { readonly platform: NodeJS.Platform; readonly arch: string; readonly release: string },
) {
  const version = /^(?:Headless)?Chrome\/((\d+)[\d.]*)/.exec(browser.product);
  const fullVersion = version?.[1];
  const major = version?.[2];
  if (!version || !fullVersion || !major) return null;
  const brands = (names: (version: string) => string) => [
    { brand: "Chromium", version: names(major) },
    { brand: "Google Chrome", version: names(major) },
    { brand: "Not A(Brand", version: names("99") },
  ];
  return {
    userAgent: browser.userAgent.replace(/HeadlessChrome\/[\d.]+/, chromeToken(major)),
    userAgentMetadata: {
      brands: brands((value) => value),
      fullVersionList: brands((value) => (value === major ? fullVersion : `${value}.0.0.0`)),
      platform: UA_PLATFORMS[host.platform] ?? "Unknown",
      platformVersion: host.platform === "linux" ? host.release : "",
      architecture: host.arch.startsWith("arm") ? "arm" : "x86",
      bitness: host.arch.endsWith("64") ? "64" : "32",
      model: "",
      mobile: false,
      wow64: false,
    },
  };
}

export async function presentAsChrome(
  cdp: CDPSession,
  host: { readonly platform: NodeJS.Platform; readonly arch: string },
): Promise<void> {
  try {
    const browser = (await cdp.send("Browser.getVersion")) as {
      readonly product: string;
      readonly userAgent: string;
    };
    const identity = chromeIdentity(browser, { ...host, release: NodeOS.release() });
    if (identity) await cdp.send("Emulation.setUserAgentOverride", identity);
  } catch {
    // Identity presentation is best-effort; the page still works without it.
  }
}

const previewPermissions = new WeakMap<BrowserContext, Promise<void>>();

export function grantPreviewPermissions(context: BrowserContext, page: Page): Promise<void> {
  let granted = previewPermissions.get(context);
  if (!granted) {
    granted = setPreviewPermissions(context, page);
    previewPermissions.set(context, granted);
    void granted.catch(() => previewPermissions.delete(context));
  }
  return granted;
}

const pageBrowserContextId = async (context: BrowserContext, page: Page) => {
  const pageSession = await context.newCDPSession(page);
  try {
    const { targetInfo } = (await pageSession.send("Target.getTargetInfo")) as {
      targetInfo: { browserContextId?: string };
    };
    return targetInfo.browserContextId;
  } finally {
    await pageSession.detach().catch(() => undefined);
  }
};

const setPreviewPermissions = async (context: BrowserContext, page: Page) => {
  const browser = context.browser();
  if (!browser) throw new Error("The browser context has no browser.");
  const browserContextId = await pageBrowserContextId(context, page);
  let session: CDPSession | undefined;
  let closed = false;
  context.once("close", () => {
    closed = true;
    void session?.detach().catch(() => undefined);
  });
  const created = await browser.newBrowserCDPSession();
  session = created;
  try {
    if (closed) throw new Error("The browser context closed.");
    await created.send("Browser.grantPermissions", {
      ...(browserContextId ? { browserContextId } : {}),
      permissions: ["clipboardSanitizedWrite", "loopbackNetwork"],
    });
  } catch (cause) {
    await created.detach().catch(() => undefined);
    throw cause;
  }
};

export interface BrowserContextsOptions {
  readonly profilesDir: string;
  readonly executable: () => Promise<string>;
  readonly sandboxDisabled: boolean;
  readonly idleBrowserMs?: number;
  readonly chromeVersion?: string;
  readonly platform?: NodeJS.Platform;
  readonly browserType?: Launcher;
}

export class BrowserHostContexts {
  private readonly options: BrowserContextsOptions;
  private readonly contexts = new Map<string, Promise<BrowserContext>>();
  private readonly clearing = new Map<string, Promise<void>>();
  private browser: Promise<Browser> | undefined;
  private closing: Promise<void> | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingSharedContexts = 0;
  private launchDiagnostic: BrowserHostDiagnosticError | undefined;

  constructor(options: BrowserContextsOptions) {
    this.options = options;
  }

  get diagnostic(): BrowserHostDiagnosticError | undefined {
    return this.launchDiagnostic;
  }

  private chromium() {
    return this.options.browserType ?? chromium;
  }

  private async launchOptions() {
    const executable = await this.options.executable();
    const platform = this.options.platform ?? process.platform;
    const userAgent = chromeUserAgent(this.options.chromeVersion ?? BROWSER_VERSION, platform);
    const wasm = platform === "linux" ? await wasmTrapArgs(this.chromium()) : undefined;
    return {
      executable,
      env: process.env,
      args: [
        "--disable-gpu",
        "--force-device-scale-factor=2",
        "--disable-blink-features=AutomationControlled",
        ...(userAgent ? [`--user-agent=${userAgent}`] : []),
        ...(wasm?.args ?? []),
      ],
      ignoreDefaultArgs: ["--enable-automation", ...(wasm ? [wasm.disabled] : [])],
      headless: true,
      chromiumSandbox: !this.options.sandboxDisabled,
    };
  }

  private async launch<A>(
    executable: string,
    start: (executablePath: string) => Promise<A>,
  ): Promise<A> {
    try {
      return await start(executable);
    } catch (cause) {
      const output = cause instanceof Error ? cause.message : String(cause);
      const diagnostic = diagnoseLaunchFailure({
        executable,
        output,
        uid: process.getuid?.(),
        platform: this.options.platform ?? process.platform,
      });
      if (diagnostic) {
        this.launchDiagnostic = diagnostic;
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

  private sharedBrowser() {
    if (!this.browser) {
      const launched = this.launchOptions().then(async ({ executable, ...options }) => {
        const browser = await this.launch(executable, (executablePath) =>
          this.chromium().launch({ ...options, executablePath }),
        );
        stubWorkerBadges(browser);
        browser.on("disconnected", () => {
          if (this.browser === launched) this.browser = undefined;
        });
        return browser;
      });
      this.browser = launched;
      void launched.catch(() => {
        if (this.browser === launched) this.browser = undefined;
      });
    }
    return this.browser;
  }

  private async sharedContext(options?: Parameters<Browser["newContext"]>[0]) {
    clearTimeout(this.idleTimer);
    this.pendingSharedContexts += 1;
    const launched = this.sharedBrowser();
    try {
      const context = await (await launched).newContext(options);
      context.on("close", () => this.retireWhenIdle(launched));
      return context;
    } finally {
      this.pendingSharedContexts -= 1;
      this.retireWhenIdle(launched);
    }
  }

  private retireWhenIdle(launched: Promise<Browser>) {
    const delay = this.options.idleBrowserMs;
    if (delay === undefined || this.closing || this.pendingSharedContexts > 0) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.retire(launched), delay);
    this.idleTimer.unref();
  }

  private async retire(launched: Promise<Browser>) {
    const browser = await launched.catch(() => undefined);
    if (!browser || this.browser !== launched || this.pendingSharedContexts > 0) return;
    if (browser.contexts().length > 0) return;
    this.browser = undefined;
    await browser.close().catch(() => undefined);
  }

  contextFor(profileId: string, isolationKey?: string): Promise<BrowserContext> {
    if (this.closing) return Promise.reject(new Error("The browser host is closed."));
    const key = JSON.stringify([profileId, isolationKey ?? null]);
    const cached = this.contexts.get(key);
    if (cached) return cached;
    const cleared = this.clearing.get(key)?.catch(() => undefined) ?? Promise.resolve();
    const pending = cleared
      .then(() => {
        if (this.closing) throw new Error("The browser host is closed.");
        return this.createContext(profileId, isolationKey);
      })
      .then(async (context) => {
        context.on("close", () => {
          if (this.contexts.get(key) === pending) this.contexts.delete(key);
        });
        for (const page of context.pages()) await page.close().catch(() => undefined);
        if (this.closing) {
          await context.close().catch(() => undefined);
          throw new Error("The browser host is closed.");
        }
        return context;
      });
    this.contexts.set(key, pending);
    void pending.catch(() => {
      if (this.contexts.get(key) === pending) this.contexts.delete(key);
    });
    return pending;
  }

  private async createContext(profileId: string, isolationKey?: string) {
    const contextOptions = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 };
    if (isolationKey !== undefined || profileId === INCOGNITO_BROWSER_PROFILE_ID) {
      return this.sharedContext(contextOptions);
    }
    const directory = this.profileDirectory(profileId);
    await NodeFS.mkdir(directory, { recursive: true });
    const { executable, ...options } = await this.launchOptions();
    const context = await this.launch(executable, (executablePath) =>
      this.chromium().launchPersistentContext(directory, {
        ...options,
        ...contextOptions,
        executablePath,
      }),
    );
    stubWorkerBadges(context);
    return context;
  }

  private profileDirectory(profileId: string) {
    const encoded = encodeURIComponent(profileId);
    return NodePath.join(
      this.options.profilesDir,
      profileId === "." || profileId === ".." ? encoded.replaceAll(".", "%2E") : encoded,
    );
  }

  async scratchPage(): Promise<Page> {
    if (this.closing) throw new Error("The browser host is closed.");
    const context = await this.sharedContext();
    try {
      const page = await context.newPage();
      page.once("close", () => void context.close().catch(() => undefined));
      return page;
    } catch (cause) {
      await context.close().catch(() => undefined);
      throw cause;
    }
  }

  async clearProfile(profileId: string): Promise<void> {
    if (profileId === INCOGNITO_BROWSER_PROFILE_ID) return;
    const key = JSON.stringify([profileId, null]);
    const existing = this.clearing.get(key);
    if (existing) return existing;
    const clearing = (async () => {
      const pending = this.contexts.get(key);
      if (pending) {
        this.contexts.delete(key);
        const context = await pending.catch(() => undefined);
        await context?.close();
      }
      await NodeFS.rm(this.profileDirectory(profileId), { recursive: true, force: true });
    })();
    this.clearing.set(key, clearing);
    try {
      await clearing;
    } finally {
      if (this.clearing.get(key) === clearing) this.clearing.delete(key);
    }
  }

  close(): Promise<void> {
    this.closing ??= this.dispose();
    return this.closing;
  }

  private async dispose() {
    clearTimeout(this.idleTimer);
    await Promise.allSettled([
      ...this.clearing.values(),
      ...[...this.contexts.values()].map(async (pending) => (await pending).close()),
    ]);
    const browser = await this.browser?.catch(() => undefined);
    await browser?.close().catch(() => undefined);
    this.contexts.clear();
    this.browser = undefined;
  }
}
