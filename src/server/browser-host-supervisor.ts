import { spawn, spawnSync } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Context, Effect, Layer, Scope } from "effect";
import {
  browserAutomationResponseSchema,
  browserAutomationRequestSchema,
  type BrowserAutomationRequest,
} from "../contracts/browser-automation.ts";
import {
  BROWSER_HOST_PROTOCOL_VERSION,
  type BrowserHostHello,
  type BrowserHostSetup,
} from "../contracts/browser-host.ts";
import { environmentRootBase } from "./environment-root";
import { parseBrowserHostHostMessage } from "../browser-host/protocol";

export class BrowserHostSetupRequiredError extends Error {
  readonly setup: BrowserHostSetup;
  constructor(setup: BrowserHostSetup) {
    super(`The browser host requires setup (${setup.need}): run \`${setup.command}\`.`);
    this.name = "BrowserHostSetupRequiredError";
    this.setup = setup;
  }
}

export class BrowserHostRemoteError extends Error {
  readonly _tag: string;
  readonly detail: unknown;
  constructor(tag: string, message: string, detail?: unknown) {
    super(message);
    this.name = "BrowserHostRemoteError";
    this._tag = tag;
    this.detail = detail;
  }
}

export class BrowserHostUnavailableError extends Error {
  readonly _tag = "BrowserAutomationRemoteUnavailableError";
  constructor(message: string) {
    super(message);
    this.name = "BrowserHostUnavailableError";
  }
}

export interface LocalBrowserHostOptions {
  readonly environmentId: string;
  readonly runtimeRoot?: string;
  readonly executablePath?: string;
  readonly sandboxDisabled?: boolean;
  readonly serverEpoch?: string;
  readonly hostVersion?: string;
  readonly entryPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly startupTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
  readonly autoInstall?: boolean;
}

interface PendingRequest {
  readonly child: ChildProcessWithoutNullStreams;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export function defaultBrowserHostEntryPath(): string {
  return fileURLToPath(new URL("../../dist/browser-host/main.js", import.meta.url));
}

export function browserHostRuntimeRoot(environmentId: string): string {
  return join(environmentRootBase(), environmentId, "browser");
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

export class LocalBrowserHostClient {
  readonly options: LocalBrowserHostOptions;
  private child: ChildProcessWithoutNullStreams | undefined;
  private reader: Interface | undefined;
  private hello: BrowserHostHello | undefined;
  private setup: BrowserHostSetup | undefined;
  private starting: Promise<BrowserHostHello> | undefined;
  private stopping: Promise<void> | undefined;
  private readonly pending = new Map<string, PendingRequest>();
  private requestSeq = 0;
  private closed = false;

  constructor(options: LocalBrowserHostOptions) {
    this.options = options;
  }

  get runtimeRoot(): string {
    return resolve(this.options.runtimeRoot ?? browserHostRuntimeRoot(this.options.environmentId));
  }

  get currentHello(): BrowserHostHello | undefined {
    return this.hello;
  }

  get supportedOperations(): ReadonlyArray<string> {
    return this.hello?.supportedOperations ?? [];
  }

  get running(): boolean {
    return (
      this.child !== undefined && this.child.exitCode === null && this.child.signalCode === null
    );
  }

  private spawnHost(): ChildProcessWithoutNullStreams {
    const entry =
      this.options.entryPath ??
      process.env.SPROUT_BROWSER_HOST_ENTRY ??
      defaultBrowserHostEntryPath();
    const args = [
      entry,
      "--environment-id",
      this.options.environmentId,
      "--runtime-root",
      this.runtimeRoot,
    ];
    if (this.options.executablePath !== undefined)
      args.push("--executable", this.options.executablePath);
    if (this.options.sandboxDisabled) args.push("--sandbox-disable");
    if (this.options.serverEpoch !== undefined)
      args.push("--server-epoch", this.options.serverEpoch);
    if (this.options.hostVersion !== undefined)
      args.push("--host-version", this.options.hostVersion);
    if (this.options.autoInstall === false) args.push("--no-install");
    const env = { ...process.env, ...(this.options.env ?? {}) };
    if (this.options.sandboxDisabled) env.SPROUT_BROWSER_SANDBOX = "0";
    if (this.options.executablePath !== undefined)
      env.SPROUT_BROWSER_HOST_EXECUTABLE = this.options.executablePath;
    const child = spawn(process.execPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env,
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    return child;
  }

  start(): Promise<BrowserHostHello> {
    if (this.hello && this.running) return Promise.resolve(this.hello);
    if (this.starting) return this.starting;
    if (this.closed)
      return Promise.reject(new BrowserHostUnavailableError("The browser host client is closed."));
    const startupTimeoutMs = this.options.startupTimeoutMs ?? 120_000;
    const starting = new Promise<BrowserHostHello>((resolveStart, rejectStart) => {
      let settled = false;
      let child: ChildProcessWithoutNullStreams;
      try {
        child = this.spawnHost();
      } catch (cause) {
        rejectStart(
          new BrowserHostUnavailableError(cause instanceof Error ? cause.message : String(cause)),
        );
        return;
      }
      this.child = child;
      this.setup = undefined;
      let stderrTail = "";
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
        if (settled) return;
        if (!this.hello) return;
        settled = true;
        clearTimeout(startupTimer);
        this.starting = undefined;
        resolveStart(this.hello);
      };
      const startupTimer = setTimeout(() => {
        fail(
          new BrowserHostUnavailableError(
            "The browser host did not complete its handshake in time.",
          ),
        );
        if (child.pid !== undefined) killChildTree(child.pid, "SIGKILL");
      }, startupTimeoutMs);
      startupTimer.unref();
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-4000);
      });
      child.on("error", (cause) => {
        const error = new BrowserHostUnavailableError(
          `The browser host failed to start: ${cause.message}`,
        );
        fail(error);
        this.rejectForChild(child, new BrowserHostUnavailableError(cause.message));
      });
      child.on("exit", (code, signal) => {
        const unavailable = new BrowserHostUnavailableError(
          this.setup
            ? `The browser host requires setup (${this.setup.need}): run \`${this.setup.command}\`.`
            : `The browser host exited before completing the request (code ${code ?? "null"}, signal ${signal ?? "none"}). ${stderrTail.slice(-500)}`,
        );
        if (this.child === child) {
          this.child = undefined;
          this.hello = undefined;
          this.reader?.close();
          this.reader = undefined;
          this.rejectAll(unavailable);
        } else {
          this.rejectForChild(child, unavailable);
        }
        if (!settled) fail(unavailable);
      });
      const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
      this.reader = reader;
      reader.on("line", (line) => {
        let message;
        try {
          message = parseBrowserHostHostMessage(line);
        } catch (cause) {
          failConnection(
            new BrowserHostUnavailableError(
              `Malformed browser host message: ${cause instanceof Error ? cause.message : String(cause)}`,
            ),
          );
          return;
        }
        if (message.type === "hello") {
          const hello = message.hello;
          if (hello.protocolVersion !== BROWSER_HOST_PROTOCOL_VERSION) {
            failConnection(
              new BrowserHostUnavailableError(
                `The browser host speaks protocol ${hello.protocolVersion}, expected ${BROWSER_HOST_PROTOCOL_VERSION}.`,
              ),
            );
            return;
          }
          if (hello.environmentId !== this.options.environmentId) {
            failConnection(
              new BrowserHostUnavailableError("The browser host reported a different environment."),
            );
            return;
          }
          if (
            this.options.hostVersion !== undefined &&
            hello.hostVersion !== this.options.hostVersion
          ) {
            failConnection(
              new BrowserHostUnavailableError(
                `The browser host version ${hello.hostVersion} does not match ${this.options.hostVersion}.`,
              ),
            );
            return;
          }
          if (
            this.options.serverEpoch !== undefined &&
            hello.serverEpoch !== this.options.serverEpoch
          ) {
            failConnection(
              new BrowserHostUnavailableError(
                "The browser host reported a different server epoch.",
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
          fail(new BrowserHostSetupRequiredError(message.setup));
          if (child.pid !== undefined) killChildTree(child.pid, "SIGTERM");
          return;
        }
        if (message.type === "response") {
          let response;
          try {
            response = browserAutomationResponseSchema.parse(message.response);
          } catch (cause) {
            failConnection(
              new BrowserHostUnavailableError(
                `Malformed browser host response: ${cause instanceof Error ? cause.message : String(cause)}`,
              ),
            );
            return;
          }
          const pending = this.pending.get(response.requestId);
          if (!pending || pending.child !== child) return;
          this.pending.delete(response.requestId);
          clearTimeout(pending.timer);
          if (response.ok) pending.resolve(response.result ?? null);
          else {
            pending.reject(
              new BrowserHostRemoteError(
                response.error?._tag ?? "BrowserAutomationMalformedResponseError",
                response.error?.message ?? "Browser host returned an error.",
                response.error?.detail,
              ),
            );
          }
        }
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
      throw new BrowserHostRemoteError(
        "BrowserAutomationExecutionError",
        "The request environment does not match this browser host client.",
      );
    }
    await this.start();
    const child = this.child;
    if (!child || !this.running) {
      throw new BrowserHostUnavailableError("The browser host is not running.");
    }
    const requestId = `browser-host-${++this.requestSeq}`;
    return new Promise<unknown>((resolveRequest, rejectRequest) => {
      const timeoutMs = Math.min(parsed.timeoutMs + 5_000, 180_000);
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        rejectRequest(
          new BrowserHostRemoteError(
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
          new BrowserHostUnavailableError(cause instanceof Error ? cause.message : String(cause)),
        );
      }
    });
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    const child = this.child;
    if (!child || !this.running) {
      this.child = undefined;
      this.hello = undefined;
      return Promise.resolve();
    }
    const stopping = (async () => {
      const stopTimeoutMs = this.options.stopTimeoutMs ?? 5_000;
      const exited = new Promise<void>((resolveExit) => {
        child.once("exit", () => resolveExit());
      });
      try {
        child.stdin.write(`${JSON.stringify({ type: "shutdown" })}\n`);
        child.stdin.end();
      } catch {}
      const stopped = await Promise.race([
        exited.then(() => true),
        new Promise<boolean>((resolveTimeout) => {
          const timer = setTimeout(() => resolveTimeout(false), stopTimeoutMs);
          timer.unref();
          child.once("exit", () => clearTimeout(timer));
        }),
      ]);
      if (!stopped && child.pid !== undefined) {
        killChildTree(child.pid, "SIGTERM");
        const term = await Promise.race([
          exited.then(() => true),
          new Promise<boolean>((resolveTimeout) => {
            const timer = setTimeout(() => resolveTimeout(false), 2_000);
            timer.unref();
          }),
        ]);
        if (!term && child.pid !== undefined) {
          killChildTree(child.pid, "SIGKILL");
          await Promise.race([
            exited,
            new Promise<void>((resolveTimeout) => {
              const timer = setTimeout(resolveTimeout, 2_000);
              timer.unref();
            }),
          ]);
        }
      }
      this.rejectAll(new BrowserHostUnavailableError("The browser host was stopped."));
      if (this.child === child) {
        this.child = undefined;
        this.reader?.close();
        this.reader = undefined;
        this.hello = undefined;
      }
      this.starting = undefined;
    })();
    this.stopping = stopping;
    return stopping.finally(() => {
      if (this.stopping === stopping) this.stopping = undefined;
    });
  }

  async restart(): Promise<BrowserHostHello> {
    await this.stop();
    return this.start();
  }

  /** Stop the host and remove its environment-scoped runtime root (profiles, temp artifacts, tools). */
  async cleanupRuntimeScope(): Promise<void> {
    await this.stop();
    await rm(this.runtimeRoot, { recursive: true, force: true });
  }

  /** Close the client after stopping, rejecting any further requests. */
  async close(): Promise<void> {
    await this.stop();
    this.closed = true;
  }
}

export function createLocalBrowserHostClient(
  options: LocalBrowserHostOptions,
): LocalBrowserHostClient {
  return new LocalBrowserHostClient(options);
}

export interface BrowserHostSupervisorShape {
  readonly start: Effect.Effect<
    BrowserHostHello,
    BrowserHostUnavailableError | BrowserHostSetupRequiredError
  >;
  readonly request: (request: BrowserAutomationRequest) => Effect.Effect<unknown, Error>;
  readonly stop: Effect.Effect<void>;
  readonly restart: Effect.Effect<
    BrowserHostHello,
    BrowserHostUnavailableError | BrowserHostSetupRequiredError
  >;
  readonly cleanup: Effect.Effect<void>;
  readonly client: LocalBrowserHostClient;
}

export class BrowserHostSupervisor extends Context.Service<
  BrowserHostSupervisor,
  BrowserHostSupervisorShape
>()("sprout/BrowserHostSupervisor") {}

export function makeBrowserHostSupervisorLayer(
  options: LocalBrowserHostOptions,
): Layer.Layer<BrowserHostSupervisor, never, Scope.Scope> {
  return Layer.effect(
    BrowserHostSupervisor,
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
      const client = new LocalBrowserHostClient(options);
      yield* Effect.addFinalizer(() => Effect.promise(() => client.close().catch(() => undefined)));
      void scope;
      return BrowserHostSupervisor.of({
        start: Effect.tryPromise({
          try: () => client.start(),
          catch: (cause) =>
            cause instanceof BrowserHostSetupRequiredError
              ? cause
              : cause instanceof BrowserHostUnavailableError
                ? cause
                : new BrowserHostUnavailableError(
                    cause instanceof Error ? cause.message : String(cause),
                  ),
        }),
        request: (request) => Effect.tryPromise(() => client.request(request)),
        stop: Effect.promise(() => client.stop()),
        restart: Effect.tryPromise({
          try: () => client.restart(),
          catch: (cause) =>
            cause instanceof BrowserHostSetupRequiredError
              ? cause
              : cause instanceof BrowserHostUnavailableError
                ? cause
                : new BrowserHostUnavailableError(
                    cause instanceof Error ? cause.message : String(cause),
                  ),
        }),
        cleanup: Effect.promise(() => client.cleanupRuntimeScope()),
        client,
      });
    }),
  );
}
