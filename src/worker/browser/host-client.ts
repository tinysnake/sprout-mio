import {
  spawn,
  spawnSync,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio,
} from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import { z } from "zod";
import {
  browserAutomationRequestSchema,
  browserAutomationResponseSchema,
  type BrowserAutomationRequest,
} from "../../contracts/browser-automation";
import {
  BROWSER_HOST_PROTOCOL_VERSION,
  browserHostHelloSchema,
  browserHostSetupSchema,
  type BrowserHostHello,
  type BrowserHostSetup,
} from "../../contracts/browser-host";

const hostMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("hello"), hello: browserHostHelloSchema }),
  z.strictObject({ type: z.literal("setup"), setup: browserHostSetupSchema }),
  z.strictObject({
    type: z.literal("response"),
    response: browserAutomationResponseSchema,
  }),
]);

export class WorkerBrowserSetupRequiredError extends Error {
  readonly setup: BrowserHostSetup;
  constructor(setup: BrowserHostSetup) {
    super(`The browser host requires setup (${setup.need}): run \`${setup.command}\`.`);
    this.name = "BrowserHostSetupRequiredError";
    this.setup = setup;
  }
}

export class WorkerBrowserRemoteError extends Error {
  readonly _tag: string;
  readonly detail: unknown;
  constructor(tag: string, message: string, detail?: unknown) {
    super(message);
    this.name = "BrowserHostRemoteError";
    this._tag = tag;
    this.detail = detail;
  }
}

export class WorkerBrowserUnavailableError extends Error {
  readonly _tag = "BrowserAutomationRemoteUnavailableError";
  constructor(message: string) {
    super(message);
    this.name = "BrowserHostUnavailableError";
  }
}

interface PendingRequest {
  readonly child: ChildProcessWithoutNullStreams;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface WorkerHostExitInfo {
  readonly pid: number | undefined;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly setup: BrowserHostSetup | undefined;
  readonly expected: boolean;
  readonly stderrTail: string;
}

export interface WorkerBrowserHostClientOptions {
  readonly environmentId: string;
  readonly runtimeRoot: string;
  readonly entryPath: string;
  readonly hostVersion: string;
  readonly browserVersion: string;
  readonly executablePath: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly startupTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
  readonly spawn?: (
    command: string,
    args: ReadonlyArray<string>,
    options: SpawnOptionsWithoutStdio,
  ) => ChildProcessWithoutNullStreams;
  readonly onExit?: (info: WorkerHostExitInfo) => void;
}

function killChildTree(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {}
  }
}

export class WorkerBrowserHostClient {
  readonly options: WorkerBrowserHostClientOptions;
  private child: ChildProcessWithoutNullStreams | undefined;
  private reader: Interface | undefined;
  private hello: BrowserHostHello | undefined;
  private setup: BrowserHostSetup | undefined;
  private starting: Promise<BrowserHostHello> | undefined;
  private stopping: Promise<void> | undefined;
  private stopRequested = false;
  private closed = false;
  private readonly pending = new Map<string, PendingRequest>();
  private requestSeq = 0;

  constructor(options: WorkerBrowserHostClientOptions) {
    this.options = options;
  }

  get currentHello(): BrowserHostHello | undefined {
    return this.hello;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get running(): boolean {
    return (
      this.child !== undefined && this.child.exitCode === null && this.child.signalCode === null
    );
  }

  private spawnHost(): ChildProcessWithoutNullStreams {
    const args = [
      this.options.entryPath,
      "--environment-id",
      this.options.environmentId,
      "--runtime-root",
      this.options.runtimeRoot,
      "--executable",
      this.options.executablePath,
      "--host-version",
      this.options.hostVersion,
      "--no-install",
    ];
    const env: NodeJS.ProcessEnv = { ...process.env, ...(this.options.env ?? {}) };
    if (env.SPROUT_BROWSER_SANDBOX === "0") args.push("--sandbox-disable");
    const spawnImpl = this.options.spawn ?? spawn;
    return spawnImpl(process.execPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env,
      detached: process.platform !== "win32",
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
  }

  start(): Promise<BrowserHostHello> {
    if (this.hello && this.running) return Promise.resolve(this.hello);
    if (this.starting) return this.starting;
    if (this.closed)
      return Promise.reject(
        new WorkerBrowserUnavailableError("The browser host client is closed."),
      );
    this.stopRequested = false;
    const startupTimeoutMs = this.options.startupTimeoutMs ?? 15_000;
    const starting = new Promise<BrowserHostHello>((resolveStart, rejectStart) => {
      let settled = false;
      let child: ChildProcessWithoutNullStreams;
      try {
        child = this.spawnHost();
      } catch (cause) {
        rejectStart(
          new WorkerBrowserUnavailableError(cause instanceof Error ? cause.message : String(cause)),
        );
        return;
      }
      this.child = child;
      this.setup = undefined;
      let stderr = "";
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(startupTimer);
        this.starting = undefined;
        rejectStart(error);
      };
      const failConnection = (error: Error) => {
        if (!settled) {
          fail(error);
          if (child.pid !== undefined) killChildTree(child.pid, "SIGTERM");
          return;
        }
        this.rejectForChild(child, error);
        if (child.pid !== undefined) killChildTree(child.pid, "SIGTERM");
      };
      const succeed = () => {
        if (settled || !this.hello) return;
        settled = true;
        clearTimeout(startupTimer);
        this.starting = undefined;
        resolveStart(this.hello);
      };
      const startupTimer = setTimeout(() => {
        fail(
          new WorkerBrowserUnavailableError(
            "The browser host did not complete its handshake in time.",
          ),
        );
        if (child.pid !== undefined) killChildTree(child.pid, "SIGKILL");
      }, startupTimeoutMs);
      startupTimer.unref();
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-4000);
      });
      child.on("error", (cause) => {
        const error = new WorkerBrowserUnavailableError(
          `The browser host failed to start: ${cause.message}`,
        );
        fail(error);
        this.rejectForChild(child, new WorkerBrowserUnavailableError(cause.message));
      });
      child.on("exit", (code, signal) => {
        const unavailable = new WorkerBrowserUnavailableError(
          this.setup
            ? `The browser host requires setup (${this.setup.need}): run \`${this.setup.command}\`.`
            : `The browser host exited before completing the request (code ${code ?? "null"}, signal ${signal ?? "none"}). ${stderr.slice(-500)}`,
        );
        const wasCurrent = this.child === child;
        if (wasCurrent) {
          this.child = undefined;
          this.hello = undefined;
          this.reader?.close();
          this.reader = undefined;
          this.rejectAll(unavailable);
        } else {
          this.rejectForChild(child, unavailable);
        }
        this.starting = undefined;
        if (!settled) fail(unavailable);
        this.options.onExit?.({
          pid: child.pid,
          code,
          signal,
          setup: this.setup,
          expected: this.stopRequested,
          stderrTail: stderr.slice(-1000),
        });
      });
      const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
      this.reader = reader;
      reader.on("line", (line) => {
        let message: z.infer<typeof hostMessageSchema>;
        try {
          message = hostMessageSchema.parse(JSON.parse(line));
        } catch (cause) {
          failConnection(
            new WorkerBrowserUnavailableError(
              `Malformed browser host message: ${cause instanceof Error ? cause.message : String(cause)}`,
            ),
          );
          return;
        }
        if (message.type === "hello") {
          const hello = message.hello;
          if (hello.protocolVersion !== BROWSER_HOST_PROTOCOL_VERSION) {
            failConnection(
              new WorkerBrowserUnavailableError(
                `The browser host speaks protocol ${hello.protocolVersion}, expected ${BROWSER_HOST_PROTOCOL_VERSION}.`,
              ),
            );
            return;
          }
          if (hello.environmentId !== this.options.environmentId) {
            failConnection(
              new WorkerBrowserUnavailableError(
                "The browser host reported a different environment.",
              ),
            );
            return;
          }
          if (hello.hostVersion !== this.options.hostVersion) {
            failConnection(
              new WorkerBrowserUnavailableError(
                `The browser host version ${hello.hostVersion} does not match ${this.options.hostVersion}.`,
              ),
            );
            return;
          }
          if (hello.browserVersion !== this.options.browserVersion) {
            failConnection(
              new WorkerBrowserUnavailableError(
                `The browser version ${hello.browserVersion} does not match ${this.options.browserVersion}.`,
              ),
            );
            return;
          }
          this.hello = hello;
          succeed();
          return;
        }
        if (message.type === "setup") {
          this.setup = message.setup;
          fail(new WorkerBrowserSetupRequiredError(message.setup));
          if (child.pid !== undefined) killChildTree(child.pid, "SIGTERM");
          return;
        }
        const response = message.response;
        const pending = this.pending.get(response.requestId);
        if (!pending || pending.child !== child) return;
        this.pending.delete(response.requestId);
        clearTimeout(pending.timer);
        if (response.ok) pending.resolve(response.result ?? null);
        else
          pending.reject(
            new WorkerBrowserRemoteError(
              response.error?._tag ?? "BrowserAutomationMalformedResponseError",
              response.error?.message ?? "Browser host returned an error.",
              response.error?.detail,
            ),
          );
      });
      child.stdin.on("error", () => undefined);
    });
    this.starting = starting;
    void starting.catch(() => {
      if (this.starting === starting) this.starting = undefined;
    });
    return starting;
  }

  private rejectAll(error: Error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private rejectForChild(child: ChildProcessWithoutNullStreams, error: Error) {
    for (const [requestId, pending] of this.pending) {
      if (pending.child !== child) continue;
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(requestId);
    }
  }

  async request(request: BrowserAutomationRequest): Promise<unknown> {
    const parsed = browserAutomationRequestSchema.parse(request);
    if (parsed.environmentId !== this.options.environmentId) {
      throw new WorkerBrowserRemoteError(
        "BrowserAutomationExecutionError",
        "The request environment does not match this browser host client.",
      );
    }
    await this.start();
    const child = this.child;
    if (!child || !this.running)
      throw new WorkerBrowserUnavailableError("The browser host is not running.");
    const requestId = `browser-host-${++this.requestSeq}`;
    return new Promise<unknown>((resolveRequest, rejectRequest) => {
      const timeoutMs = Math.min(parsed.timeoutMs + 5_000, 180_000);
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        rejectRequest(
          new WorkerBrowserRemoteError(
            "BrowserAutomationTimeoutError",
            `The browser host did not answer ${parsed.operation} within ${timeoutMs}ms.`,
            { timeoutMs },
          ),
        );
      }, timeoutMs);
      timer.unref();
      this.pending.set(requestId, {
        child,
        resolve: resolveRequest,
        reject: rejectRequest,
        timer,
      });
      try {
        child.stdin.write(
          `${JSON.stringify({ type: "request", request: { ...parsed, requestId } })}\n`,
        );
      } catch (cause) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        rejectRequest(
          new WorkerBrowserUnavailableError(cause instanceof Error ? cause.message : String(cause)),
        );
      }
    });
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.closed = true;
    this.stopRequested = true;
    const child = this.child;
    if (!child || !this.running) {
      this.child = undefined;
      this.hello = undefined;
      return Promise.resolve();
    }
    const stopping = (async () => {
      const stopTimeoutMs = this.options.stopTimeoutMs ?? 2_000;
      const exited = new Promise<boolean>((resolveExit) => {
        const timer = setTimeout(() => resolveExit(false), stopTimeoutMs);
        timer.unref();
        child.once("exit", () => {
          clearTimeout(timer);
          resolveExit(true);
        });
      });
      try {
        child.stdin.write(`${JSON.stringify({ type: "shutdown" })}\n`);
      } catch {}
      if (!(await exited) && child.pid !== undefined) {
        killChildTree(child.pid, "SIGTERM");
        await new Promise<void>((resolveWait) => {
          const timer = setTimeout(resolveWait, 1_000);
          timer.unref();
          child.once("exit", () => {
            clearTimeout(timer);
            resolveWait();
          });
        });
        try {
          process.kill(child.pid, 0);
          killChildTree(child.pid, "SIGKILL");
        } catch {}
      }
      this.child = undefined;
      this.hello = undefined;
    })();
    this.stopping = stopping;
    return stopping;
  }
}
