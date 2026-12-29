import {
  BROWSER_HOST_CONTROL_MAX_COMMANDS,
  type BrowserHostControlResult,
  type BrowserHostControlResultError,
} from "../contracts/browser-host";
import type { BrowserAutomationRequest } from "../contracts/browser-automation";
import {
  BrowserHostRemoteError,
  BrowserHostSetupRequiredError,
  BrowserHostUnavailableError,
} from "./browser-host-supervisor";

interface PendingRequest {
  readonly request: BrowserAutomationRequest;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface Waiter {
  readonly resolve: (commands: BrowserAutomationRequest[]) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface ChannelState {
  readonly commands: BrowserAutomationRequest[];
  readonly pending: Map<string, PendingRequest>;
  readonly waiters: Waiter[];
}

const channels = new Map<string, ChannelState>();

function channelFor(machineId: string): ChannelState {
  const existing = channels.get(machineId);
  if (existing) return existing;
  const created: ChannelState = { commands: [], pending: new Map(), waiters: [] };
  channels.set(machineId, created);
  return created;
}

function mapControlError(error: BrowserHostControlResultError): Error {
  if (error.tag === "BrowserHostSetupRequiredError" && error.setup)
    return new BrowserHostSetupRequiredError(error.setup);
  if (error.tag === "BrowserHostUnavailableError")
    return new BrowserHostUnavailableError(error.message);
  return new BrowserHostRemoteError(error.tag, error.message, error.detail);
}

function dispatch(machineId: string): void {
  const channel = channels.get(machineId);
  if (!channel) return;
  while (channel.commands.length > 0 && channel.waiters.length > 0) {
    const waiter = channel.waiters.shift()!;
    clearTimeout(waiter.timer);
    const commands = channel.commands.splice(0, BROWSER_HOST_CONTROL_MAX_COMMANDS);
    waiter.resolve(commands);
  }
}

export function requestWorkerBrowser(
  machineId: string,
  request: BrowserAutomationRequest,
): Promise<unknown> {
  const channel = channelFor(machineId);
  if (channel.pending.has(request.requestId))
    return Promise.reject(
      new BrowserHostRemoteError(
        "BrowserAutomationExecutionError",
        "A browser request with this requestId is already pending.",
      ),
    );
  return new Promise<unknown>((resolveRequest, rejectRequest) => {
    const timeoutMs = Math.min(request.timeoutMs + 5_000, 180_000);
    const timer = setTimeout(() => {
      const pending = channel.pending.get(request.requestId);
      if (!pending) return;
      channel.pending.delete(request.requestId);
      const index = channel.commands.findIndex(
        (command) => command.requestId === request.requestId,
      );
      if (index >= 0) channel.commands.splice(index, 1);
      pending.reject(
        new BrowserHostRemoteError(
          "BrowserAutomationTimeoutError",
          `The remote browser host did not answer ${request.operation} within ${timeoutMs}ms.`,
          { timeoutMs },
        ),
      );
    }, timeoutMs);
    timer.unref();
    channel.pending.set(request.requestId, {
      request,
      resolve: resolveRequest,
      reject: rejectRequest,
      timer,
    });
    channel.commands.push(request);
    dispatch(machineId);
  });
}

export async function pollWorkerBrowser(
  machineId: string,
  results: ReadonlyArray<BrowserHostControlResult>,
  waitMs: number,
): Promise<BrowserAutomationRequest[]> {
  const channel = channelFor(machineId);
  for (const result of results) {
    const pending = channel.pending.get(result.requestId);
    if (!pending) continue;
    channel.pending.delete(result.requestId);
    clearTimeout(pending.timer);
    if (result.ok) pending.resolve(result.result === undefined ? null : result.result);
    else pending.reject(mapControlError(result.error));
  }
  if (channel.commands.length > 0) {
    const commands = channel.commands.splice(0, BROWSER_HOST_CONTROL_MAX_COMMANDS);
    dispatch(machineId);
    return commands;
  }
  if (waitMs <= 0) return [];
  return new Promise<BrowserAutomationRequest[]>((resolveWait) => {
    const waiter: Waiter = {
      resolve: (commands) => resolveWait(commands),
      timer: setTimeout(() => {
        const index = channel.waiters.indexOf(waiter);
        if (index >= 0) channel.waiters.splice(index, 1);
        resolveWait([]);
      }, waitMs),
    };
    waiter.timer.unref();
    channel.waiters.push(waiter);
  });
}

export function closeWorkerBrowserChannel(machineId: string): void {
  const channel = channels.get(machineId);
  if (!channel) return;
  channels.delete(machineId);
  const error = new BrowserHostUnavailableError("The worker disconnected.");
  for (const pending of channel.pending.values()) {
    clearTimeout(pending.timer);
    pending.reject(error);
  }
  channel.pending.clear();
  channel.commands.length = 0;
  for (const waiter of channel.waiters.splice(0)) {
    clearTimeout(waiter.timer);
    waiter.resolve([]);
  }
}

export function closeAllWorkerBrowserChannels(): void {
  for (const machineId of [...channels.keys()]) closeWorkerBrowserChannel(machineId);
}
