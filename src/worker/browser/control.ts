import {
  BROWSER_HOST_CONTROL_MAX_WAIT_MS,
  type BrowserHostControlResult,
} from "../../contracts/browser-host";
import { workerBrowserPollResponseSchema, WORKER_PROTOCOL_VERSION } from "../../contracts/worker";
import type { WorkerSession } from "../../contracts/worker-session";
import { ID_PREFIXES, newId } from "../../contracts/ids";
import type { Identity } from "../identity";
import { handleBrowserControlCommand, type WorkerBrowserRuntime } from "./supervisor";

const DEFAULT_WAIT_MS = 5_000;
const DEFAULT_POLL_MS = 100;
const FETCH_TIMEOUT_MARGIN_MS = 10_000;

export interface WorkerBrowserControlLoopOptions {
  readonly identity: Identity;
  readonly runtime: WorkerBrowserRuntime;
  readonly pollMs?: number;
  readonly waitMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export class WorkerBrowserControlLoop {
  private readonly identity: Identity;
  private readonly runtime: WorkerBrowserRuntime;
  private readonly pollMs: number;
  private readonly waitMs: number;
  private readonly fetchImpl: typeof fetch;
  private session: WorkerSession | undefined;
  private stopped = false;
  private readonly stopSignal = new AbortController();
  private abort: AbortController | undefined;
  private results: BrowserHostControlResult[] = [];
  private active = 0;
  private running: Promise<void>;

  constructor(options: WorkerBrowserControlLoopOptions) {
    this.identity = options.identity;
    this.runtime = options.runtime;
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.waitMs = Math.min(options.waitMs ?? DEFAULT_WAIT_MS, BROWSER_HOST_CONTROL_MAX_WAIT_MS);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.running = this.pump();
  }

  setSession(session: WorkerSession | undefined): void {
    if (this.session === session) return;
    this.session = session;
    this.abort?.abort();
  }

  private delay(ms: number, signal?: AbortSignal): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return new Promise((resolveDelay) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.stopSignal.signal.removeEventListener("abort", onAbort);
        resolveDelay();
      };
      const onAbort = () => finish();
      timer = setTimeout(finish, ms);
      timer.unref();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.stopSignal.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async pump(): Promise<void> {
    while (!this.stopped) {
      const session = this.session;
      if (!session) {
        await this.delay(50);
        continue;
      }
      if (this.active >= 16 && this.results.length === 0) {
        await this.delay(50);
        continue;
      }
      const controller = new AbortController();
      this.abort = controller;
      const waitMs =
        this.results.length > 0 ? 0 : this.active > 0 ? Math.min(this.pollMs, 100) : this.waitMs;
      const sending = this.results;
      this.results = [];
      const restore = () => {
        if (sending.length > 0) this.results = [...sending, ...this.results].slice(0, 16);
      };
      let response: Awaited<ReturnType<typeof this.fetchImpl>>;
      try {
        response = await this.fetchImpl(`${this.identity.server}/api/worker/browser`, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(waitMs + FETCH_TIMEOUT_MARGIN_MS),
          ]),
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            version: WORKER_PROTOCOL_VERSION,
            requestId: newId(ID_PREFIXES.request),
            secret: this.identity.secret,
            session,
            results: sending,
            waitMs,
          }),
        });
      } catch {
        restore();
        if (this.abort === controller) this.abort = undefined;
        if (!this.stopped) await this.delay(controller.signal.aborted ? 100 : 1_000);
        continue;
      }
      if (this.abort === controller) this.abort = undefined;
      let parsed: ReturnType<typeof workerBrowserPollResponseSchema.parse>;
      try {
        parsed = workerBrowserPollResponseSchema.parse(await response.json());
      } catch {
        restore();
        if (!this.stopped) await this.delay(1_000);
        continue;
      }
      if (!parsed.ok) {
        restore();
        if (!this.stopped) await this.delay(parsed.error.code === "stopping" ? 500 : 1_000);
        continue;
      }
      for (const command of parsed.data.commands) {
        if (this.stopped) break;
        this.active += 1;
        void handleBrowserControlCommand(this.runtime, command)
          .then((result) => {
            if (!this.stopped) this.results.push(result);
          })
          .catch((error: unknown) => {
            if (!this.stopped)
              this.results.push({
                requestId: command.requestId,
                ok: false,
                error: {
                  tag: "BrowserHostUnavailableError",
                  message: error instanceof Error ? error.message : "The browser host failed.",
                },
              });
          })
          .finally(() => {
            this.active -= 1;
          });
      }
      if (parsed.data.commands.length === 0 && this.results.length === 0 && !this.stopped)
        await this.delay(this.pollMs);
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.stopSignal.abort();
    this.abort?.abort();
    await this.running.catch(() => undefined);
  }
}

export function startWorkerBrowserControlLoop(
  options: WorkerBrowserControlLoopOptions,
): WorkerBrowserControlLoop {
  return new WorkerBrowserControlLoop(options);
}
