import { spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import {
  browserAutomationRequestSchema,
  type BrowserAutomationRequest,
} from "../contracts/browser-automation";
import {
  BROWSER_HOST_PROTOCOL_VERSION,
  type BrowserHostHello,
  type BrowserHostSetup,
} from "../contracts/browser-host";
import { parseBrowserHostHostMessage } from "../browser-host/protocol";
import {
  BrowserHostRemoteError,
  BrowserHostSetupRequiredError,
  BrowserHostUnavailableError,
} from "./browser-host-supervisor";
import { containerBrowserCapability } from "./container-provider";
import { db } from "../db";
import { projectEnvironment } from "../db/schema";
import { eq } from "drizzle-orm";
import { spawnContainerExecInteractive } from "./container-runtime";
import {
  bindContainerBrowserHost,
  cleanupContainerBrowserRuntimeSync,
  containerBrowserHostForEnvironment as existingContainerBrowserHostForEnvironment,
  registerContainerBrowserHost,
  unregisterContainerBrowserHost,
  type ContainerBrowserHostLifecycle,
} from "./container-browser-lifecycle";
import type { ContainerBrowserCapability } from "../contracts/container-browser";
import type { BrowserHostClient } from "./browser/broker";

interface PendingRequest {
  readonly child: ChildProcessWithoutNullStreams;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface ContainerBrowserHostOptions {
  readonly environmentId: string;
  readonly serverEpoch?: string;
  readonly startupTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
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

export class ContainerBrowserHostClient
  implements BrowserHostClient, ContainerBrowserHostLifecycle
{
  readonly environmentId: string;
  readonly options: ContainerBrowserHostOptions;
  private child: ChildProcessWithoutNullStreams | undefined;
  private reader: Interface | undefined;
  private hello: BrowserHostHello | undefined;
  private setup: BrowserHostSetup | undefined;
  private starting: Promise<BrowserHostHello> | undefined;
  private stopping: Promise<void> | undefined;
  private closed = false;
  private containerId: string | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private requestSeq = 0;

  constructor(options: ContainerBrowserHostOptions) {
    this.options = options;
    this.environmentId = options.environmentId;
    registerContainerBrowserHost(this.environmentId, this);
  }

  get currentHello(): BrowserHostHello | undefined {
    return this.hello;
  }

  get running(): boolean {
    return (
      this.child !== undefined && this.child.exitCode === null && this.child.signalCode === null
    );
  }

  private capability(): ContainerBrowserCapability {
    const projectId = db
      .select({ projectId: projectEnvironment.projectId })
      .from(projectEnvironment)
      .where(eq(projectEnvironment.environmentId, this.environmentId))
      .get()?.projectId;
    if (!projectId) {
      return {
        state: "unavailable",
        reason: "start_failed",
        message: "The container environment project binding is missing.",
      };
    }
    return containerBrowserCapability(projectId, this.environmentId);
  }

  private spawnHost(capability: Extract<ContainerBrowserCapability, { state: "ready" }>) {
    const args = [
      "/bin/sh",
      "-c",
      'root="$1"; shift; mkdir -p "$root" || exit 1; printf "%s\\n" "$$" > "$root/host.pid" || exit 1; exec "$@"',
      "sh",
      capability.runtimeRoot,
      capability.nodePath,
      capability.entryPath,
      "--environment-id",
      this.environmentId,
      "--runtime-root",
      capability.runtimeRoot,
      "--executable",
      capability.executablePath,
      "--host-version",
      capability.hostVersion,
      ...(this.options.serverEpoch === undefined
        ? []
        : ["--server-epoch", this.options.serverEpoch]),
      "--no-install",
      "--sandbox-disable",
    ];
    return spawnContainerExecInteractive(capability.containerId, args, {
      workdir: "/workspace",
    });
  }

  private cleanupContainer(containerId: string): void {
    try {
      cleanupContainerBrowserRuntimeSync(containerId, this.environmentId);
    } catch {}
  }

  start(): Promise<BrowserHostHello> {
    if (this.hello && this.running) return Promise.resolve(this.hello);
    if (this.starting) return this.starting;
    if (this.closed) {
      return Promise.reject(new BrowserHostUnavailableError("The browser host client is closed."));
    }
    const startupTimeoutMs = this.options.startupTimeoutMs ?? 15_000;
    const starting = new Promise<BrowserHostHello>((resolveStart, rejectStart) => {
      let settled = false;
      let child: ChildProcessWithoutNullStreams;
      let capability: Extract<ContainerBrowserCapability, { state: "ready" }>;
      try {
        const probed = this.capability();
        if (probed.state !== "ready") {
          rejectStart(
            new BrowserHostUnavailableError(
              `Container BrowserHost is unavailable (${probed.reason}): ${probed.message}`,
            ),
          );
          return;
        }
        capability = probed;
        this.containerId = capability.containerId;
        bindContainerBrowserHost(this.environmentId, this, capability.containerId);
        child = this.spawnHost(capability);
      } catch (cause) {
        rejectStart(
          cause instanceof BrowserHostUnavailableError
            ? cause
            : new BrowserHostUnavailableError(
                cause instanceof Error ? cause.message : String(cause),
              ),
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
          this.cleanupContainer(capability.containerId);
          if (child.pid !== undefined) killChildTree(child.pid, "SIGTERM");
          return;
        }
        this.rejectForChild(child, error);
        this.cleanupContainer(capability.containerId);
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
          new BrowserHostUnavailableError(
            "The browser host did not complete its handshake in time.",
          ),
        );
        this.cleanupContainer(capability.containerId);
        if (child.pid !== undefined) killChildTree(child.pid, "SIGKILL");
      }, startupTimeoutMs);
      startupTimer.unref();
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-4000);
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
            : `The browser host exited before completing the request (code ${code ?? "null"}, signal ${signal ?? "none"}). ${stderr.slice(-500)}`,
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
        this.starting = undefined;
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
          if (hello.environmentId !== this.environmentId) {
            failConnection(
              new BrowserHostUnavailableError("The browser host reported a different environment."),
            );
            return;
          }
          if (hello.hostVersion !== capability.hostVersion) {
            failConnection(
              new BrowserHostUnavailableError(
                `The browser host version ${hello.hostVersion} does not match ${capability.hostVersion}.`,
              ),
            );
            return;
          }
          if (hello.browserVersion !== capability.browserVersion) {
            failConnection(
              new BrowserHostUnavailableError(
                `The browser version ${hello.browserVersion} does not match ${capability.browserVersion}.`,
              ),
            );
            return;
          }
          if (hello.platform !== capability.platform || hello.arch !== capability.arch) {
            failConnection(
              new BrowserHostUnavailableError(
                `The browser host platform ${hello.platform}-${hello.arch} does not match ${capability.platform}-${capability.arch}.`,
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
          this.cleanupContainer(capability.containerId);
          if (child.pid !== undefined) killChildTree(child.pid, "SIGTERM");
          return;
        }
        const response = message.response;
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
    if (parsed.environmentId !== this.environmentId) {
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

  stopSync(): void {
    this.closed = true;
    this.starting = undefined;
    this.stopping = undefined;
    const child = this.child;
    this.child = undefined;
    this.hello = undefined;
    this.reader?.close();
    this.reader = undefined;
    this.rejectAll(new BrowserHostUnavailableError("The browser host was stopped."));
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.stdin.destroy();
      } catch {}
      if (child.pid !== undefined) killChildTree(child.pid, "SIGTERM");
    }
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    const child = this.child;
    const stopping = (async () => {
      if (child && child.exitCode === null && child.signalCode === null) {
        const stopTimeoutMs = this.options.stopTimeoutMs ?? 5_000;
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
          child.stdin.end();
        } catch {}
        if (!(await exited) && child.pid !== undefined) {
          killChildTree(child.pid, "SIGTERM");
          await new Promise<void>((resolveWait) => {
            const timer = setTimeout(resolveWait, 1_500);
            timer.unref();
            child.once("exit", () => {
              clearTimeout(timer);
              resolveWait();
            });
          });
          if (child.exitCode === null && child.signalCode === null) {
            killChildTree(child.pid, "SIGKILL");
            await new Promise<void>((resolveWait) => {
              const timer = setTimeout(resolveWait, 1_000);
              timer.unref();
              child.once("exit", () => {
                clearTimeout(timer);
                resolveWait();
              });
            });
          }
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
      if (this.containerId) this.cleanupContainer(this.containerId);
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

  async close(): Promise<void> {
    try {
      await this.stop();
    } finally {
      this.closed = true;
      unregisterContainerBrowserHost(this.environmentId, this);
    }
  }
}

export function containerBrowserHostForEnvironment(
  environmentId: string,
  options: Omit<ContainerBrowserHostOptions, "environmentId"> = {},
): ContainerBrowserHostClient {
  const existing = existingContainerBrowserHostForEnvironment(environmentId);
  if (existing instanceof ContainerBrowserHostClient) return existing;
  return new ContainerBrowserHostClient({ environmentId, ...options });
}
