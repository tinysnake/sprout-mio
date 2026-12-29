import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  browserAutomationOperationSchema,
  browserAutomationStatusSchema,
  type BrowserAutomationOperation,
  type BrowserAutomationRequest,
  type BrowserAutomationStatus,
} from "../src/contracts/browser-automation";
import {
  browserEventSchema,
  browserListResultSchema,
  type BrowserEvent,
  type BrowserSessionSnapshot,
} from "../src/contracts/browser";
import { REQUEST_ID_HEADER } from "../src/server/request-context";
import { BrowserBroker, type BrowserHostClient } from "../src/server/browser/broker";
import { browserCommandResponse, browserEventsResponse } from "../src/server/browser/transport";

const environmentId = "env_01234567";
const chatId = "cnv_01234567";
const scope = { environmentId, chatId };
const initialState = "epoch-1";

interface FakeTab {
  readonly environmentId: string;
  readonly chatId: string;
  readonly tabId: string;
  readonly agentSessionId: string;
  readonly generation: number;
  readonly serverEpoch: string;
  readonly profileId: string;
  readonly isolationKey?: string;
  readonly openerTabId?: string;
  url: string;
  title: string;
  loading: boolean;
}

type FakeHook = (request: BrowserAutomationRequest) => Promise<void> | void;

class FakeBrowserHost implements BrowserHostClient {
  readonly requests: BrowserAutomationRequest[] = [];
  readonly tabs = new Map<string, FakeTab>();
  readonly closedTabs: string[] = [];
  onRequest: FakeHook = () => {};
  snapshotData = "iVBORw0KGgo=";
  private nextTab = 0;

  private newTabId(): string {
    this.nextTab += 1;
    return `btb_${this.nextTab.toString(16).padStart(8, "0")}`;
  }

  private tabsFor(request: BrowserAutomationRequest): FakeTab[] {
    return [...this.tabs.values()].filter(
      (tab) => tab.environmentId === request.environmentId && tab.chatId === request.chatId,
    );
  }

  private statusFor(tab: FakeTab, request: BrowserAutomationRequest): BrowserAutomationStatus {
    return browserAutomationStatusSchema.parse({
      environmentId: request.environmentId,
      chatId: request.chatId,
      agentSessionId: request.agentSessionId,
      serverEpoch: request.serverEpoch,
      available: true,
      visible: false,
      tabId: tab.tabId,
      url: tab.url.length > 0 ? tab.url : null,
      title: tab.title,
      loading: tab.loading,
      control: {
        owner: "agent",
        ownedByCaller: tab.agentSessionId === request.agentSessionId,
        generation: tab.generation,
      },
      tabs: this.tabsFor(request).map((candidate) => ({
        tabId: candidate.tabId,
        url: candidate.url.length > 0 ? candidate.url : null,
        ...(candidate.openerTabId === undefined ? {} : { openerTabId: candidate.openerTabId }),
        owner: "agent",
        ownedByCaller: candidate.agentSessionId === request.agentSessionId,
        visible: false,
        profileId: candidate.profileId,
        agentSessionId: candidate.agentSessionId,
        generation: candidate.generation,
        serverEpoch: candidate.serverEpoch,
        ...(candidate.isolationKey === undefined ? {} : { isolationKey: candidate.isolationKey }),
      })),
      profiles: [
        { id: "default", name: "Default" },
        { id: "incognito", name: "Incognito", incognito: true },
      ],
      defaultProfileId: "default",
    });
  }

  private emptyStatus(request: BrowserAutomationRequest): BrowserAutomationStatus {
    return browserAutomationStatusSchema.parse({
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
      tabs: this.tabsFor(request).map((candidate) => ({
        tabId: candidate.tabId,
        url: candidate.url.length > 0 ? candidate.url : null,
        ...(candidate.openerTabId === undefined ? {} : { openerTabId: candidate.openerTabId }),
        owner: "agent",
        ownedByCaller: candidate.agentSessionId === request.agentSessionId,
        visible: false,
        profileId: candidate.profileId,
        agentSessionId: candidate.agentSessionId,
        generation: candidate.generation,
        serverEpoch: candidate.serverEpoch,
        ...(candidate.isolationKey === undefined ? {} : { isolationKey: candidate.isolationKey }),
      })),
      profiles: [
        { id: "default", name: "Default" },
        { id: "incognito", name: "Incognito", incognito: true },
      ],
      defaultProfileId: "default",
    });
  }

  private requireTab(request: BrowserAutomationRequest): FakeTab {
    const tab =
      request.tabId !== undefined ? this.tabs.get(request.tabId) : this.tabsFor(request).at(0);
    if (!tab || tab.chatId !== request.chatId || tab.environmentId !== request.environmentId)
      throw new Error(`fake host: missing tab for ${request.operation}`);
    return tab;
  }

  private input(request: BrowserAutomationRequest): Record<string, unknown> {
    return typeof request.input === "object" && request.input !== null
      ? (request.input as Record<string, unknown>)
      : {};
  }

  async request(request: BrowserAutomationRequest): Promise<unknown> {
    this.requests.push(request);
    await this.onRequest(request);
    const input = this.input(request);
    switch (request.operation) {
      case "open": {
        let tab = request.tabId !== undefined ? this.tabs.get(request.tabId) : undefined;
        if (!tab) {
          const tabId = this.newTabId();
          const profileId = typeof input.profileId === "string" ? input.profileId : "default";
          const isolationKey =
            input.profileId === undefined || profileId === "incognito" ? tabId : undefined;
          tab = {
            environmentId: request.environmentId,
            chatId: request.chatId,
            tabId,
            agentSessionId: request.agentSessionId,
            generation: request.generation,
            serverEpoch: request.serverEpoch,
            profileId,
            ...(isolationKey === undefined ? {} : { isolationKey }),
            url: "",
            title: "",
            loading: false,
          };
          this.tabs.set(tabId, tab);
        }
        if (typeof input.url === "string") {
          tab.url = input.url;
          tab.title = "Example";
        }
        return this.statusFor(tab, request);
      }
      case "status": {
        const tab = request.tabId !== undefined ? this.tabs.get(request.tabId) : undefined;
        return tab ? this.statusFor(tab, request) : this.emptyStatus(request);
      }
      case "navigate": {
        const tab = this.requireTab(request);
        if (typeof input.url === "string") {
          tab.url = input.url;
          tab.title = "Example";
        } else if (
          typeof input.target === "object" &&
          input.target !== null &&
          (input.target as { kind?: unknown }).kind === "environment-port"
        ) {
          const target = input.target as {
            port: number;
            protocol?: string;
            path?: string;
          };
          tab.url = `${target.protocol ?? "http"}://127.0.0.1:${target.port}${target.path ?? "/"}`;
          tab.title = "Local";
        }
        return this.statusFor(tab, request);
      }
      case "snapshot": {
        const tab = this.requireTab(request);
        return {
          environmentId: request.environmentId,
          chatId: request.chatId,
          tabId: tab.tabId,
          agentSessionId: tab.agentSessionId,
          generation: request.generation,
          serverEpoch: request.serverEpoch,
          url: tab.url,
          title: tab.title,
          loading: tab.loading,
          visibleText: "Example page",
          accessibilityTree: [{ role: "WebArea", name: "Example" }],
          consoleEntries: [],
          networkEntries: [],
          actionTimeline: [],
          screenshot: {
            mimeType: "image/png",
            data: this.snapshotData,
            width: 800,
            height: 600,
          },
        };
      }
      case "resize": {
        const tab = this.requireTab(request);
        const mode = input.mode;
        const setting =
          mode === "freeform"
            ? {
                _tag: "freeform" as const,
                width: Number(input.width),
                height: Number(input.height),
              }
            : mode === "preset"
              ? {
                  _tag: "preset" as const,
                  width: 375,
                  height: 667,
                  presetId: String(input.preset),
                }
              : { _tag: "fill" as const };
        return { tabId: tab.tabId, setting };
      }
      case "setColorScheme": {
        const tab = this.requireTab(request);
        return { tabId: tab.tabId, colorScheme: String(input.colorScheme) };
      }
      case "close": {
        const tab = this.requireTab(request);
        this.tabs.delete(tab.tabId);
        this.closedTabs.push(tab.tabId);
        return null;
      }
      case "click":
      case "hover":
      case "type":
      case "press":
      case "scroll":
      case "evaluate":
      case "waitFor":
      case "select":
      case "drag":
      case "upload":
      case "dialog":
      case "recordingStart":
      case "recordingStop": {
        this.requireTab(request);
        return { operation: request.operation, requestId: request.requestId };
      }
    }
  }
}

interface HarnessOptions {
  readonly idleMs?: number;
  readonly sweepMs?: number;
  readonly now?: () => number;
}

interface Harness {
  readonly host: FakeBrowserHost;
  readonly broker: BrowserBroker;
  readonly request: (
    operation: BrowserAutomationOperation,
    overrides?: Partial<Omit<BrowserAutomationRequest, "operation" | "input">> & {
      readonly input?: unknown;
    },
  ) => BrowserAutomationRequest;
  readonly open: (
    agentSessionId?: string,
    extra?: Partial<Omit<BrowserAutomationRequest, "operation" | "input">> & {
      readonly input?: unknown;
    },
  ) => Promise<BrowserAutomationStatus>;
  readonly setEpoch: (epoch: string) => void;
  readonly advance: (ms: number) => void;
}

const openBrokers: BrowserBroker[] = [];

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function harness(options: HarnessOptions = {}): Harness {
  let epoch: string = initialState;
  let clock = 1_000_000;
  let sequence = 0;
  const host = new FakeBrowserHost();
  const broker = new BrowserBroker({
    currentServerEpoch: () => epoch,
    hostForEnvironment: () => host,
    now: options.now ?? (() => clock),
    idleMs: options.idleMs ?? 60_000,
    sweepMs: options.sweepMs ?? 60_000,
  });
  openBrokers.push(broker);
  const request: Harness["request"] = (operation, overrides = {}) => {
    sequence += 1;
    return {
      requestId: `req-${sequence}`,
      environmentId,
      chatId,
      agentSessionId: "agent-a",
      generation: 0,
      serverEpoch: epoch,
      operation: browserAutomationOperationSchema.parse(operation),
      input: overrides.input ?? {},
      timeoutMs: 5_000,
      ...overrides,
    } as BrowserAutomationRequest;
  };
  const open: Harness["open"] = async (agentSessionId = "agent-a", extra = {}) => {
    const status = await broker.request(
      request("open", {
        agentSessionId,
        input: { url: "https://example.com/" },
        ...extra,
      }),
    );
    return browserAutomationStatusSchema.parse(status);
  };
  return {
    host,
    broker,
    request,
    open,
    setEpoch(next) {
      epoch = next;
    },
    advance(ms) {
      clock += ms;
    },
  };
}

function tabIdOf(status: BrowserAutomationStatus): string {
  if (!status.tabId) throw new Error("expected tabId");
  return status.tabId;
}

function eventCollector(broker: BrowserBroker) {
  const events: BrowserEvent[] = [];
  const unsubscribe = broker.subscribe(scope, (event) => events.push(event));
  return { events, unsubscribe };
}

afterEach(async () => {
  await Promise.all(openBrokers.splice(0).map((broker) => broker.close()));
  vi.useRealTimers();
});

describe("BrowserBroker isolation and ordering", () => {
  it("gives parallel agent sessions separate tabs and rejects cross-agent actions", async () => {
    const { broker, host, open, request } = harness();
    const tabA = tabIdOf(await open("agent-a"));
    const tabB = tabIdOf(await open("agent-b"));

    expect(tabA).not.toBe(tabB);
    const list = browserListResultSchema.parse(broker.list(scope));
    expect(list.sessions.map((session) => [session.tabId, session.agentSessionId])).toEqual(
      expect.arrayContaining([
        [tabA, "agent-a"],
        [tabB, "agent-b"],
      ]),
    );
    expect(list.sessions).toHaveLength(2);

    const sameTab = tabIdOf(await open("agent-a"));
    expect(sameTab).toBe(tabA);
    expect(broker.list(scope).sessions).toHaveLength(2);

    const crossed = broker.request(
      request("click", { agentSessionId: "agent-b", tabId: tabA, input: { x: 1, y: 2 } }),
    );
    await expect(crossed).rejects.toMatchObject({
      _tag: "BrowserAutomationControlInterruptedError",
      reason: "agentMismatch",
    });
    expect(host.requests.filter((entry) => entry.operation === "click")).toHaveLength(0);

    const crossedRead = broker.request(
      request("snapshot", { agentSessionId: "agent-b", tabId: tabA, input: {} }),
    );
    await expect(crossedRead).rejects.toMatchObject({
      _tag: "BrowserAutomationControlInterruptedError",
      reason: "agentMismatch",
    });
    expect(host.requests.filter((entry) => entry.operation === "snapshot")).toHaveLength(0);

    const own = await broker.request(
      request("click", { agentSessionId: "agent-b", tabId: tabB, input: { x: 1, y: 2 } }),
    );
    expect(own).toMatchObject({ operation: "click" });
    const clickTabs = host.requests
      .filter((entry) => entry.operation === "click")
      .map((entry) => entry.tabId);
    expect(clickTabs).toEqual([tabB]);
  });

  it("serializes actions on the same tab in request order", async () => {
    const { broker, host, open, request } = harness();
    const tabId = tabIdOf(await open());
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const seen: string[] = [];

    host.onRequest = async (entry) => {
      if (entry.operation !== "click") return;
      seen.push(`start:${entry.requestId}`);
      if (entry.requestId === "req-serial-1") {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      seen.push(`end:${entry.requestId}`);
    };

    const first = broker.request(
      request("click", { requestId: "req-serial-1", tabId, input: { selector: "#one" } }),
    );
    await firstStarted.promise;
    const second = broker.request(
      request("click", { requestId: "req-serial-2", tabId, input: { selector: "#two" } }),
    );
    await Promise.resolve();
    expect(seen).toEqual(["start:req-serial-1"]);
    expect(
      host.requests.filter((entry) => entry.operation === "click").map((entry) => entry.requestId),
    ).toEqual(["req-serial-1"]);

    releaseFirst.resolve();
    await Promise.all([first, second]);
    expect(seen).toEqual([
      "start:req-serial-1",
      "end:req-serial-1",
      "start:req-serial-2",
      "end:req-serial-2",
    ]);
  });
});

describe("BrowserBroker control ownership", () => {
  it("rejects stale agent actions after human takeover and after release", async () => {
    const { broker, host, open, request } = harness();
    const tabId = tabIdOf(await open());
    const { events } = eventCollector(broker);

    const taken = await broker.take({ ...scope, tabId, viewerId: "viewer-a" });
    expect(taken.generation).toBe(1);
    expect(events.at(-1)).toMatchObject({ type: "navigated", generation: 1 });

    const rejectedWhileHeld = broker.request(request("click", { tabId, generation: 0 }));
    await expect(rejectedWhileHeld).rejects.toMatchObject({
      _tag: "BrowserAutomationControlInterruptedError",
      reason: "humanControl",
    });
    expect(host.requests.filter((entry) => entry.operation === "click")).toHaveLength(0);

    await expect(broker.request(request("click", { tabId, generation: 1 }))).rejects.toMatchObject({
      reason: "humanControl",
    });

    const humanResult = await broker.humanAction({
      ...scope,
      tabId,
      viewerId: "viewer-a",
      requestId: "req-human-1",
      operation: "click",
      input: { selector: "#human" },
    });
    expect(humanResult).toMatchObject({ operation: "click" });

    await expect(
      broker.humanAction({
        ...scope,
        tabId,
        viewerId: "viewer-b",
        requestId: "req-human-2",
        operation: "click",
        input: { selector: "#intruder" },
      }),
    ).rejects.toMatchObject({ reason: "humanControl" });

    const released = await broker.release({ ...scope, tabId, viewerId: "viewer-a" });
    expect(released.generation).toBe(2);
    expect(events.at(-1)).toMatchObject({ type: "navigated", generation: 2 });

    await expect(broker.request(request("click", { tabId, generation: 1 }))).rejects.toMatchObject({
      _tag: "BrowserAutomationControlInterruptedError",
      reason: "interrupted",
    });
    expect(host.requests.filter((entry) => entry.operation === "click")).toHaveLength(1);

    const resumed = await broker.request(request("click", { tabId, generation: 2 }));
    expect(resumed).toMatchObject({ operation: "click" });
    expect(host.requests.filter((entry) => entry.operation === "click")).toHaveLength(2);
  });

  it("cancels queued agent work on takeover only after running work drains", async () => {
    const { broker, host, open, request } = harness();
    const tabId = tabIdOf(await open());
    const started = deferred();
    const finishFirst = deferred();
    let takeoverDone = false;

    host.onRequest = async (entry) => {
      if (entry.operation === "click" && entry.requestId === "req-drain-1") {
        started.resolve();
        await finishFirst.promise;
      }
    };

    const running = broker.request(request("click", { requestId: "req-drain-1", tabId }));
    await started.promise;
    const queued = broker.request(request("click", { requestId: "req-drain-2", tabId }));
    const takeover = broker.take({ ...scope, tabId, viewerId: "viewer-a" }).then(() => {
      takeoverDone = true;
    });
    await Promise.resolve();
    expect(takeoverDone).toBe(false);

    finishFirst.resolve();
    await running;
    await expect(queued).rejects.toMatchObject({
      _tag: "BrowserAutomationControlInterruptedError",
      reason: "interrupted",
    });
    await takeover;
    expect(takeoverDone).toBe(true);
    expect(
      host.requests.filter((entry) => entry.operation === "click").map((entry) => entry.requestId),
    ).toEqual(["req-drain-1"]);
  });

  it("releases controlled tabs when a viewer disconnects", async () => {
    const { broker, open } = harness();
    const tabId = tabIdOf(await open());
    await broker.take({ ...scope, tabId, viewerId: "viewer-a" });
    expect(broker.list(scope).sessions[0]?.generation).toBe(1);

    await broker.disconnectViewer("viewer-a", scope);
    const snapshot = broker.list(scope).sessions[0];
    expect(snapshot?.generation).toBe(2);
    await expect(
      broker.humanAction({
        ...scope,
        tabId,
        viewerId: "viewer-a",
        requestId: "req-after-disconnect",
        operation: "click",
        input: {},
      }),
    ).rejects.toMatchObject({ reason: "humanControl" });

    const result = await broker.request({
      requestId: "req-react",
      environmentId,
      chatId,
      tabId,
      agentSessionId: "agent-a",
      generation: 2,
      serverEpoch: initialState,
      operation: "click",
      input: {},
      timeoutMs: 5_000,
    });
    expect(result).toMatchObject({ operation: "click" });
  });
});

describe("BrowserBroker epoch, idle, and event behavior", () => {
  it("invalidates old tabs when the runtime server epoch changes", async () => {
    const { broker, open, request, setEpoch, advance } = harness();
    const { events } = eventCollector(broker);
    const oldTab = tabIdOf(await open());
    expect(broker.list(scope).revision).toBe(1);

    setEpoch("epoch-2");
    await expect(
      broker.request(request("click", { tabId: oldTab, serverEpoch: "epoch-1" })),
    ).rejects.toMatchObject({
      _tag: "BrowserAutomationControlInterruptedError",
      reason: "interrupted",
    });

    const list = browserListResultSchema.parse(broker.list(scope));
    expect(list.serverEpoch).toBe("epoch-2");
    expect(list.sessions).toEqual([]);
    expect(events.at(-1)).toMatchObject({
      type: "closed",
      tabId: oldTab,
      serverEpoch: "epoch-2",
    });
    expect(list.revision).toBe(events.at(-1)?.revision);

    advance(1000);
    const fresh = await open();
    expect(tabIdOf(fresh)).not.toBe(oldTab);
    expect(broker.list(scope).sessions.map((session) => session.tabId)).toEqual([tabIdOf(fresh)]);
  });

  it("reclaims idle tabs, keeps human-controlled tabs, and closes them after release", async () => {
    const { broker, host, open, advance } = harness({ idleMs: 1000 });
    const { events } = eventCollector(broker);
    const idleTab = tabIdOf(await open("agent-a"));
    const controlledTab = tabIdOf(await open("agent-b"));
    await broker.take({ ...scope, tabId: controlledTab, viewerId: "viewer-a" });

    advance(1500);
    await broker.reclaimIdleNow();
    expect(host.closedTabs).toContain(idleTab);
    expect(broker.list(scope).sessions.map((session) => session.tabId)).toEqual([controlledTab]);
    expect(events.at(-1)).toMatchObject({ type: "closed", tabId: idleTab });

    await broker.release({ ...scope, tabId: controlledTab, viewerId: "viewer-a" });
    advance(1500);
    await broker.reclaimIdleNow();
    expect(host.closedTabs).toContain(controlledTab);
    expect(broker.list(scope).sessions).toEqual([]);
    expect(events.filter((event) => event.type === "closed")).toHaveLength(2);
  });

  it("runs the configurable idle sweep timer", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let now = 1_000_000;
    const { broker, host, open } = harness({
      idleMs: 100,
      sweepMs: 25,
      now: () => now,
    });
    const tabId = tabIdOf(await open());
    now += 200;
    await vi.advanceTimersByTimeAsync(25);
    for (let index = 0; index < 10 && host.closedTabs.length === 0; index += 1)
      await Promise.resolve();
    expect(host.closedTabs).toEqual([tabId]);
    expect(broker.list(scope).sessions).toEqual([]);
  });

  it("keeps list and event revisions monotonic across operations", async () => {
    const { broker, open, request } = harness();
    const { events } = eventCollector(broker);
    const tabId = tabIdOf(await open());
    await broker.request(
      request("navigate", { tabId, input: { url: "https://example.org/next" } }),
    );
    await broker.request(
      request("resize", { tabId, input: { mode: "freeform", width: 800, height: 600 } }),
    );
    await broker.request(request("setColorScheme", { tabId, input: { colorScheme: "dark" } }));
    await broker.request(request("close", { tabId }));

    expect(events.map((event) => event.type)).toEqual([
      "opened",
      "navigated",
      "resized",
      "resized",
      "closed",
    ]);
    expect(events.map((event) => event.revision)).toEqual([1, 2, 3, 4, 5]);
    for (const event of events) {
      expect(() => browserEventSchema.parse(event)).not.toThrow();
      expect(event.serverEpoch).toBe(initialState);
    }
    const list = browserListResultSchema.parse(broker.list(scope));
    expect(list.revision).toBe(5);
    expect(list.sessions).toEqual([]);
    const snapshots: BrowserSessionSnapshot[] = events
      .map((event) => ("snapshot" in event ? event.snapshot : undefined))
      .filter((snapshot): snapshot is BrowserSessionSnapshot => snapshot !== undefined);
    expect(snapshots[0]?.tabId).toBe(tabId);
  });
});

describe("Browser channel transport", () => {
  function sseReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
    const decoder = new TextDecoder();
    let buffer = "";
    const queue: Array<{ event: string; data: unknown }> = [];
    const pump = async () => {
      const { value, done } = await reader.read();
      if (done) return false;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const raw = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        let event = "message";
        const dataLines: string[] = [];
        for (const line of raw.split("\n")) {
          if (line.startsWith("event: ")) event = line.slice(7);
          else if (line.startsWith("data: ")) dataLines.push(line.slice(6));
        }
        if (dataLines.length > 0) queue.push({ event, data: JSON.parse(dataLines.join("\n")) });
        boundary = buffer.indexOf("\n\n");
      }
      return true;
    };
    return {
      async next(expected?: string): Promise<{ event: string; data: unknown }> {
        for (;;) {
          while (queue.length > 0) {
            const item = queue.shift()!;
            if (expected === undefined || item.event === expected) return item;
          }
          if (!(await pump())) throw new Error("SSE stream closed");
        }
      },
    };
  }

  it("streams ready, screenshot frames, and generation invalidation to a viewer", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { broker, host, open } = harness();
    const tabId = tabIdOf(await open());
    const request = new Request(
      `http://localhost/api/browser/events?environmentId=${environmentId}&chatId=${chatId}`,
      { headers: { [REQUEST_ID_HEADER]: "req-channel" } },
    );
    const response = await browserEventsResponse(request, {
      broker,
      authorize: async () => ({ ok: true as const, viewerId: "viewer-a" }),
      frameIntervalMs: 100,
      heartbeatMs: 10_000,
      now: () => 42,
    });
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body!.getReader();
    const events = sseReader(reader);

    const ready = await events.next("ready");
    expect(browserListResultSchema.parse(ready.data)).toMatchObject({
      environmentId,
      chatId,
      serverEpoch: initialState,
      sessions: [expect.objectContaining({ tabId })],
    });

    const frame = await events.next("frame");
    expect(frame.data).toMatchObject({
      environmentId,
      chatId,
      tabId,
      generation: 0,
      serverEpoch: initialState,
      screenshot: { mimeType: "image/png", data: host.snapshotData },
    });
    const snapshotRequest = host.requests.filter((entry) => entry.operation === "snapshot").at(-1);
    expect(snapshotRequest?.input).toEqual({ pixelsRequired: true });

    await broker.take({ ...scope, tabId, viewerId: "viewer-a" });
    const invalidate = await events.next("invalidate");
    expect(invalidate.data).toMatchObject({
      reason: "generation",
      tabId,
      generation: 1,
    });
    const browser = await events.next("browser");
    expect(browser.data).toMatchObject({ type: "navigated", tabId, generation: 1 });

    await reader.cancel();
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
    expect(broker.list(scope).sessions[0]?.generation).toBe(2);
  });

  it("forwards human commands only for the controlling viewer", async () => {
    const { broker, host, open } = harness();
    const tabId = tabIdOf(await open());
    const command = (action: string, extra: Record<string, unknown> = {}) =>
      new Request("http://localhost/api/browser/events", {
        method: "POST",
        headers: {
          [REQUEST_ID_HEADER]: "req-command",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          environmentId,
          chatId,
          tabId,
          action,
          ...extra,
        }),
      });
    const options = {
      broker,
      authorize: async () => ({ ok: true as const, viewerId: "viewer-a" }),
      requireTrustedOrigin: false,
    };

    const denied = await browserCommandResponse(
      command("input", { operation: "click", input: { selector: "#denied" } }),
      options,
    );
    expect(denied.status).toBe(403);
    expect(host.requests.filter((entry) => entry.operation === "click")).toHaveLength(0);

    const take = await browserCommandResponse(command("take"), options);
    const taken = await take.json();
    expect(taken.ok).toBe(true);
    expect(taken.data.generation).toBe(1);

    const accepted = await browserCommandResponse(
      command("input", { operation: "click", input: { selector: "#accepted" } }),
      options,
    );
    const acceptedBody = await accepted.json();
    expect(accepted.status).toBe(200);
    expect(acceptedBody).toMatchObject({ ok: true, data: { operation: "click" } });
    expect(host.requests.filter((entry) => entry.operation === "click")).toHaveLength(1);

    const release = await browserCommandResponse(command("release"), options);
    const released = await release.json();
    expect(released.ok).toBe(true);
    expect(released.data.generation).toBe(2);
  });

  it("reads viewer status without taking control and reports the controller", async () => {
    const { broker, open } = harness();
    const tabId = tabIdOf(await open());
    const command = (action: string) =>
      new Request("http://localhost/api/browser/events", {
        method: "POST",
        headers: {
          [REQUEST_ID_HEADER]: "req-status",
          "content-type": "application/json",
        },
        body: JSON.stringify({ environmentId, chatId, tabId, action }),
      });
    const options = {
      broker,
      authorize: async () => ({ ok: true as const, viewerId: "viewer-a" }),
      requireTrustedOrigin: false,
    };

    const before = await browserCommandResponse(command("status"), options);
    const beforeBody = await before.json();
    expect(before.status).toBe(200);
    expect(beforeBody.ok).toBe(true);
    expect(beforeBody.data).toMatchObject({
      controller: "agent",
      status: { tabId, url: "https://example.com/" },
    });

    await browserCommandResponse(command("take"), options);
    const taken = await (await browserCommandResponse(command("status"), options)).json();
    expect(taken.data).toMatchObject({ controller: "you", status: { tabId } });

    await browserCommandResponse(command("release"), options);
    const released = await (await browserCommandResponse(command("status"), options)).json();
    expect(released.data).toMatchObject({ controller: "agent", status: { tabId } });
  });
});
