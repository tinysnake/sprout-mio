import { runtimeSnapshot } from "../runtime";
import { browserHostForEnvironment } from "./remote-host";
import { BrowserBroker, type BrowserBrokerOptions, type BrowserChannelScope } from "./broker";

export type BrowserBrokerSingletonOptions = Partial<
  Pick<BrowserBrokerOptions, "hostForEnvironment" | "now" | "idleMs" | "sweepMs">
>;

let sharedBroker: BrowserBroker | null = null;

export function browserBroker(options: BrowserBrokerSingletonOptions = {}): BrowserBroker {
  if (sharedBroker) return sharedBroker;
  sharedBroker = new BrowserBroker({
    currentServerEpoch: () => runtimeSnapshot().bootId,
    hostForEnvironment: options.hostForEnvironment ?? browserHostForEnvironment,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.idleMs === undefined ? {} : { idleMs: options.idleMs }),
    ...(options.sweepMs === undefined ? {} : { sweepMs: options.sweepMs }),
  });
  return sharedBroker;
}

export function peekBrowserBroker(): BrowserBroker | undefined {
  return sharedBroker ?? undefined;
}

export async function closeBrowserBrokerEnvironment(environmentId: string): Promise<void> {
  if (!sharedBroker) return;
  await sharedBroker.closeEnvironment(environmentId);
}

export async function closeBrowserBrokerChat(scope: BrowserChannelScope): Promise<void> {
  if (!sharedBroker) return;
  await sharedBroker.closeChat(scope);
}

export async function closeAllBrowserBrokers(): Promise<void> {
  const broker = sharedBroker;
  sharedBroker = null;
  if (broker) await broker.close();
}
