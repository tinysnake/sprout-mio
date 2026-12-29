import { desc, eq } from "drizzle-orm";
import { capabilitySnapshotSchema } from "../../contracts/machine";
import { WORKER_STALE_AFTER_MS } from "../../contracts/worker";
import { db } from "../../db";
import { machineConnection } from "../../db/schema";
import { environmentTargetForEnvironmentId } from "../environment-target";
import { BrowserHostUnavailableError } from "../browser-host-supervisor";
import { machineRuntimeContext, localBrowserHostForEnvironment, runtimeSnapshot } from "../runtime";
import { requestWorkerBrowser } from "../worker-browser-channel";
import { containerBrowserHostForEnvironment } from "../container-browser-host";
import type { BrowserHostClient } from "./broker";
import type { BrowserAutomationRequest } from "../../contracts/browser-automation";

export class RemoteWorkerBrowserHost implements BrowserHostClient {
  readonly environmentId: string;
  readonly machineId: string;

  constructor(environmentId: string, machineId: string) {
    this.environmentId = environmentId;
    this.machineId = machineId;
  }

  private async requireReadyCapability(): Promise<void> {
    const ctx = await machineRuntimeContext();
    const connection = db
      .select()
      .from(machineConnection)
      .where(eq(machineConnection.machineId, this.machineId))
      .orderBy(desc(machineConnection.generation))
      .limit(1)
      .get();
    if (
      !connection ||
      connection.bootId !== ctx.bootId ||
      connection.status !== "open" ||
      ctx.now.getTime() - connection.lastSeenAt.getTime() >= WORKER_STALE_AFTER_MS
    ) {
      throw new BrowserHostUnavailableError(
        "The worker is not connected, so its browser host cannot be reached.",
      );
    }
    const snapshot = capabilitySnapshotSchema.safeParse(connection.capability);
    const browserHost = snapshot.success ? snapshot.data.browserHost : undefined;
    if (!browserHost) {
      throw new BrowserHostUnavailableError(
        "The worker does not report BrowserHost capability. Upgrade the worker or install BrowserHost on the machine.",
      );
    }
    if (browserHost.state !== "ready") {
      throw new BrowserHostUnavailableError(
        browserHost.message ??
          `The browser host on the worker is ${browserHost.state} (${browserHost.reason ?? "unknown"}).`,
      );
    }
  }

  async request(request: BrowserAutomationRequest): Promise<unknown> {
    if (request.environmentId !== this.environmentId) {
      throw new BrowserHostUnavailableError(
        "The browser request environment does not match the remote worker environment.",
      );
    }
    await this.requireReadyCapability();
    return requestWorkerBrowser(this.machineId, request);
  }
}

export function browserHostForEnvironment(environmentId: string): BrowserHostClient {
  const target = environmentTargetForEnvironmentId(environmentId);
  if (target?.hostScope === "worker" && target.machineId !== null) {
    return new RemoteWorkerBrowserHost(environmentId, target.machineId);
  }
  if (target?.kind === "container") {
    const serverEpoch = runtimeSnapshot().bootId;
    return containerBrowserHostForEnvironment(environmentId, {
      ...(serverEpoch === null ? {} : { serverEpoch }),
    });
  }
  return localBrowserHostForEnvironment(environmentId);
}
