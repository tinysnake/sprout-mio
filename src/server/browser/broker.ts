import { z } from "zod";
import {
  browserAutomationControlReasonSchema,
  browserAutomationOpenInputSchema,
  browserAutomationResizeResultSchema,
  browserAutomationSetColorSchemeResultSchema,
  browserAutomationSnapshotMetadataSchema,
  browserAutomationSnapshotSchema,
  browserAutomationStatusSchema,
  SERVER_BROWSER_AUTOMATION_CLIENT_ID,
  type BrowserAutomationControlReason,
  type BrowserAutomationOperation,
  type BrowserAutomationRequest,
  type BrowserAutomationSnapshot,
  type BrowserAutomationSnapshotMetadata,
  type BrowserAutomationStatus,
} from "../../contracts/browser-automation";
import type {
  BrowserAppearancePreference,
  BrowserEvent,
  BrowserListResult,
  BrowserNavStatus,
  BrowserSessionSnapshot,
  BrowserTabId,
  BrowserViewportSetting,
  BrowserZoomFactor,
} from "../../contracts/browser";
import { ID_PREFIXES, newId } from "../../contracts/ids";
import {
  BrowserHostRemoteError,
  BrowserHostUnavailableError,
  BrowserHostSetupRequiredError,
} from "../browser-host-supervisor";
import { BrowserControlInterrupted, SessionControl } from "./session-control";

export interface BrowserHostClient {
  request(request: BrowserAutomationRequest): Promise<unknown>;
  close?(): Promise<void>;
}

export interface BrowserBrokerOptions {
  readonly currentServerEpoch: () => string | null;
  readonly hostForEnvironment: (environmentId: string) => BrowserHostClient;
  readonly now?: () => number;
  readonly idleMs?: number;
  readonly sweepMs?: number;
}

export interface BrowserChannelScope {
  readonly environmentId: string;
  readonly chatId: string;
}

export interface BrowserViewerStatusInput extends BrowserChannelScope {
  readonly tabId: string;
  readonly viewerId: string;
}

export interface BrowserViewerStatusResult {
  readonly status: BrowserAutomationStatus;
  readonly controller: "agent" | "you" | "other" | "idle";
}

export interface BrowserViewerOpenInput extends BrowserChannelScope {
  readonly viewerId: string;
  readonly input?: unknown;
}

export interface BrowserTakeInput extends BrowserChannelScope {
  readonly tabId: string;
  readonly viewerId: string;
}

export interface BrowserReleaseInput extends BrowserTakeInput {}

export interface BrowserHumanActionInput extends BrowserChannelScope {
  readonly tabId: string;
  readonly viewerId: string;
  readonly requestId: string;
  readonly operation: BrowserAutomationOperation;
  readonly input: unknown;
  readonly timeoutMs?: number;
}

export interface BrowserFrame {
  readonly environmentId: string;
  readonly chatId: string;
  readonly tabId: BrowserTabId;
  readonly agentSessionId: string | null;
  readonly generation: number;
  readonly serverEpoch: string;
  readonly updatedAt: string;
  readonly url: string;
  readonly title: string;
  readonly loading: boolean;
  readonly screenshot: {
    readonly mimeType: "image/png";
    readonly data: string;
    readonly width: number;
    readonly height: number;
  };
}

export type BrowserEventDraft = BrowserEvent extends infer Event
  ? Event extends { readonly revision: number; readonly serverEpoch: string }
    ? Omit<Event, "revision" | "serverEpoch">
    : never
  : never;

const READ_OPERATIONS: ReadonlySet<BrowserAutomationOperation> = new Set([
  "status",
  "snapshot",
  "waitFor",
]);

const DEFAULT_IDLE_MS = 600_000;
const SWEEP_MS = 60_000;
const SNAPSHOT_FRAME_TIMEOUT_MS = 10_000;
const HUMAN_ACTION_TIMEOUT_MS = 15_000;

type BrowserBrokerErrorTag =
  | "BrowserAutomationControlInterruptedError"
  | "BrowserAutomationTabNotFoundError";

interface BrowserRequestScope {
  readonly operation: BrowserAutomationOperation;
  readonly environmentId: string;
  readonly chatId: string;
  readonly agentSessionId: string;
  readonly generation: number;
  readonly serverEpoch: string;
  readonly requestId: string;
  readonly timeoutMs: number;
  readonly tabId?: string;
}

export class BrowserBrokerError extends Error {
  readonly _tag: BrowserBrokerErrorTag;
  readonly reason: BrowserAutomationControlReason | undefined;
  readonly operation: BrowserAutomationOperation;
  readonly environmentId: string;
  readonly chatId: string;
  readonly agentSessionId: string;
  readonly generation: number;
  readonly serverEpoch: string;
  readonly clientId = SERVER_BROWSER_AUTOMATION_CLIENT_ID;
  readonly connectionId = "stdio";
  readonly requestId: string;
  readonly tabId: string | undefined;
  readonly timeoutMs: number;
  readonly remoteTag: string;
  readonly remoteMessageLength: number;
  readonly remoteDetailKind = "object";
  override readonly cause: unknown;

  constructor(
    scope: BrowserRequestScope,
    options: {
      readonly tag: BrowserBrokerErrorTag;
      readonly message: string;
      readonly reason?: BrowserAutomationControlReason;
      readonly cause?: unknown;
    },
  ) {
    super(options.message);
    this.name = options.tag;
    this._tag = options.tag;
    this.reason = options.reason;
    this.operation = scope.operation;
    this.environmentId = scope.environmentId;
    this.chatId = scope.chatId;
    this.agentSessionId = scope.agentSessionId;
    this.generation = scope.generation;
    this.serverEpoch = scope.serverEpoch;
    this.requestId = scope.requestId;
    this.tabId = scope.tabId;
    this.timeoutMs = scope.timeoutMs;
    this.remoteTag = options.tag;
    this.remoteMessageLength = options.message.length;
    this.cause = options.cause ?? options.message;
  }
}

interface BrowserTabRecord {
  readonly tabId: string;
  readonly environmentId: string;
  readonly chatId: string;
  readonly agentSessionId: string | null;
  readonly control: SessionControl;
  readonly serverEpoch: string;
  openerTabId?: string;
  viewport?: BrowserViewportSetting;
  profileId?: string;
  isolationKey?: string;
  navStatus: BrowserNavStatus;
  canGoBack: boolean;
  canGoForward: boolean;
  colorScheme?: BrowserAppearancePreference;
  zoomFactor?: BrowserZoomFactor;
  updatedAt: string;
  updatedAtMs: number;
  closing: boolean;
}

interface BrowserChatState {
  readonly environmentId: string;
  readonly chatId: string;
  readonly tabs: Map<string, BrowserTabRecord>;
  readonly listeners: Set<(event: BrowserEvent) => void>;
  revision: number;
}

const chatKey = (environmentId: string, chatId: string) => `${environmentId}\u0000${chatId}`;

function errorScopeFromRequest(request: BrowserAutomationRequest): BrowserRequestScope {
  return {
    operation: request.operation,
    environmentId: request.environmentId,
    chatId: request.chatId,
    agentSessionId: request.agentSessionId,
    generation: request.generation,
    serverEpoch: request.serverEpoch,
    requestId: request.requestId,
    timeoutMs: request.timeoutMs,
    ...(request.tabId === undefined ? {} : { tabId: request.tabId }),
  };
}

function errorScopeFromTab(
  tab: BrowserTabRecord,
  input: {
    operation: BrowserAutomationOperation;
    requestId: string;
    timeoutMs: number;
    serverEpoch: string;
    agentSessionId?: string;
  },
): BrowserRequestScope {
  return {
    operation: input.operation,
    environmentId: tab.environmentId,
    chatId: tab.chatId,
    agentSessionId: input.agentSessionId ?? tab.agentSessionId ?? "",
    generation: tab.control.generation,
    serverEpoch: input.serverEpoch,
    requestId: input.requestId,
    timeoutMs: input.timeoutMs,
    tabId: tab.tabId,
  };
}

function navStatusFromStatus(status: BrowserAutomationStatus): BrowserNavStatus {
  if (status.loadError) {
    return {
      _tag: "LoadFailed",
      url: status.loadError.url || status.url || "about:blank",
      title: status.title ?? "",
      code: status.loadError.code,
      description: status.loadError.description,
    };
  }
  if (status.loading && status.url) {
    return { _tag: "Loading", url: status.url, title: status.title ?? "" };
  }
  if (status.url) return { _tag: "Success", url: status.url, title: status.title ?? "" };
  return { _tag: "Idle" };
}

function navStatusFromSnapshot(
  snapshot: BrowserAutomationSnapshot | BrowserAutomationSnapshotMetadata,
): BrowserNavStatus {
  if (snapshot.loadError) {
    return {
      _tag: "LoadFailed",
      url: snapshot.loadError.url || snapshot.url || "about:blank",
      title: snapshot.title,
      code: snapshot.loadError.code,
      description: snapshot.loadError.description,
    };
  }
  if (snapshot.loading) return { _tag: "Loading", url: snapshot.url, title: snapshot.title };
  return { _tag: "Success", url: snapshot.url, title: snapshot.title };
}

function remoteControlReason(detail: unknown): BrowserAutomationControlReason | undefined {
  if (typeof detail !== "object" || detail === null || !("reason" in detail)) return undefined;
  const parsed = browserAutomationControlReasonSchema.safeParse(
    (detail as { reason?: unknown }).reason,
  );
  return parsed.success ? parsed.data : undefined;
}

export class BrowserBroker {
  private readonly options: BrowserBrokerOptions;
  private readonly now: () => number;
  private readonly idleMs: number;
  private readonly chats = new Map<string, BrowserChatState>();
  private readonly hosts = new Map<string, Set<BrowserHostClient>>();
  private readonly idleTimer: ReturnType<typeof setInterval>;
  private epoch: string | null;

  constructor(options: BrowserBrokerOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
    this.epoch = options.currentServerEpoch();
    this.idleTimer = setInterval(() => {
      void this.sweepIdle();
    }, options.sweepMs ?? SWEEP_MS);
    this.idleTimer.unref?.();
  }

  private hostFor(environmentId: string): BrowserHostClient {
    const host = this.options.hostForEnvironment(environmentId);
    if (typeof host.close === "function") {
      let hosts = this.hosts.get(environmentId);
      if (!hosts) {
        hosts = new Set();
        this.hosts.set(environmentId, hosts);
      }
      hosts.add(host);
    }
    return host;
  }

  private chatState(environmentId: string, chatId: string): BrowserChatState {
    const key = chatKey(environmentId, chatId);
    const existing = this.chats.get(key);
    if (existing) return existing;
    const created: BrowserChatState = {
      environmentId,
      chatId,
      tabs: new Map(),
      listeners: new Set(),
      revision: 0,
    };
    this.chats.set(key, created);
    return created;
  }

  private findChat(environmentId: string, chatId: string): BrowserChatState | undefined {
    return this.chats.get(chatKey(environmentId, chatId));
  }

  private requireEpoch(): string {
    const epoch = this.options.currentServerEpoch();
    if (!epoch) throw new Error("Browser runtime is not ready.");
    return epoch;
  }

  serverEpoch(): string {
    return this.syncEpoch();
  }

  private syncEpoch(): string {
    const epoch = this.requireEpoch();
    if (this.epoch === epoch) return epoch;
    this.epoch = epoch;
    for (const chat of this.chats.values()) {
      for (const tab of [...chat.tabs.values()]) {
        if (tab.serverEpoch === epoch) continue;
        chat.tabs.delete(tab.tabId);
        tab.closing = true;
        this.publishClosed(chat, tab);
        void tab.control.close().catch(() => undefined);
      }
    }
    return epoch;
  }

  private touch(tab: BrowserTabRecord) {
    const nowMs = this.now();
    tab.updatedAtMs = nowMs;
    tab.updatedAt = new Date(nowMs).toISOString();
  }

  private snapshotOf(tab: BrowserTabRecord): BrowserSessionSnapshot {
    return {
      environmentId: tab.environmentId,
      chatId: tab.chatId,
      tabId: tab.tabId as BrowserTabId,
      agentSessionId: tab.agentSessionId,
      generation: tab.control.generation,
      serverEpoch: this.requireEpoch(),
      navStatus: tab.navStatus,
      canGoBack: tab.canGoBack,
      canGoForward: tab.canGoForward,
      ...(tab.viewport === undefined ? {} : { viewport: tab.viewport }),
      ...(tab.colorScheme === undefined ? {} : { colorScheme: tab.colorScheme }),
      ...(tab.zoomFactor === undefined ? {} : { zoomFactor: tab.zoomFactor }),
      ...(tab.profileId === undefined ? {} : { profileId: tab.profileId }),
      ...(tab.isolationKey === undefined ? {} : { isolationKey: tab.isolationKey }),
      runtime: "server",
      headless: true,
      ...(tab.agentSessionId === null ? {} : { automationOwner: tab.agentSessionId }),
      ...(tab.openerTabId === undefined ? {} : { openerTabId: tab.openerTabId }),
      updatedAt: tab.updatedAt,
    };
  }

  private baseEvent(tab: BrowserTabRecord) {
    return {
      environmentId: tab.environmentId,
      chatId: tab.chatId,
      tabId: tab.tabId as BrowserTabId,
      agentSessionId: tab.agentSessionId,
      generation: tab.control.generation,
      createdAt: tab.updatedAt,
      serverEpoch: this.requireEpoch(),
    };
  }

  private publish(chat: BrowserChatState, draft: BrowserEventDraft): BrowserEvent {
    const revision = chat.revision + 1;
    chat.revision = revision;
    const event = { ...draft, revision } as BrowserEvent;
    for (const listener of chat.listeners) {
      try {
        listener(event);
      } catch {}
    }
    return event;
  }

  private publishOpened(chat: BrowserChatState, tab: BrowserTabRecord) {
    this.publish(chat, {
      ...this.baseEvent(tab),
      type: "opened",
      snapshot: this.snapshotOf(tab),
    });
  }

  private publishNavigated(chat: BrowserChatState, tab: BrowserTabRecord) {
    this.publish(chat, {
      ...this.baseEvent(tab),
      type: "navigated",
      snapshot: this.snapshotOf(tab),
    });
  }

  private publishFailed(chat: BrowserChatState, tab: BrowserTabRecord) {
    const nav = tab.navStatus;
    const base = this.baseEvent(tab);
    if (nav._tag === "LoadFailed") {
      this.publish(chat, {
        ...base,
        type: "failed",
        url: nav.url,
        title: nav.title,
        code: nav.code,
        description: nav.description,
        canGoBack: tab.canGoBack,
        canGoForward: tab.canGoForward,
      });
      return;
    }
    this.publish(chat, { ...base, type: "navigated", snapshot: this.snapshotOf(tab) });
  }

  private publishResized(chat: BrowserChatState, tab: BrowserTabRecord) {
    this.publish(chat, {
      ...this.baseEvent(tab),
      type: "resized",
      snapshot: this.snapshotOf(tab),
    });
  }

  private publishClosed(chat: BrowserChatState, tab: BrowserTabRecord) {
    this.publish(chat, { ...this.baseEvent(tab), type: "closed" });
  }

  private addTab(
    chat: BrowserChatState,
    init: {
      readonly tabId: string;
      readonly agentSessionId: string | null;
      readonly serverEpoch: string;
      readonly navStatus: BrowserNavStatus;
      readonly openerTabId?: string;
      readonly viewport?: BrowserViewportSetting;
      readonly profileId?: string;
      readonly isolationKey?: string;
      readonly canGoBack?: boolean;
      readonly canGoForward?: boolean;
    },
  ): BrowserTabRecord {
    let record!: BrowserTabRecord;
    const control = new SessionControl(init.agentSessionId, () => {
      if (record === undefined || record.closing || !chat.tabs.has(record.tabId)) return;
      this.touch(record);
      this.publishNavigated(chat, record);
    });
    const nowMs = this.now();
    record = {
      tabId: init.tabId,
      environmentId: chat.environmentId,
      chatId: chat.chatId,
      agentSessionId: init.agentSessionId,
      control,
      serverEpoch: init.serverEpoch,
      ...(init.openerTabId === undefined ? {} : { openerTabId: init.openerTabId }),
      ...(init.viewport === undefined ? {} : { viewport: init.viewport }),
      ...(init.profileId === undefined ? {} : { profileId: init.profileId }),
      ...(init.isolationKey === undefined ? {} : { isolationKey: init.isolationKey }),
      navStatus: init.navStatus,
      canGoBack: init.canGoBack ?? false,
      canGoForward: init.canGoForward ?? false,
      updatedAt: new Date(nowMs).toISOString(),
      updatedAtMs: nowMs,
      closing: false,
    };
    chat.tabs.set(record.tabId, record);
    return record;
  }

  private detachTab(chat: BrowserChatState, tab: BrowserTabRecord): void {
    if (!chat.tabs.delete(tab.tabId)) return;
    tab.closing = true;
    this.publishClosed(chat, tab);
    void tab.control.close().catch(() => undefined);
  }

  private applyStatus(tab: BrowserTabRecord, status: BrowserAutomationStatus) {
    tab.navStatus = navStatusFromStatus(status);
    if (status.viewportSetting !== undefined) tab.viewport = status.viewportSetting;
    const summary = status.tabs?.find((candidate) => candidate.tabId === tab.tabId);
    if (summary?.profileId !== undefined) tab.profileId = summary.profileId;
    if (summary?.isolationKey !== undefined) tab.isolationKey = summary.isolationKey;
    if (summary?.openerTabId !== undefined) tab.openerTabId = summary.openerTabId;
    this.touch(tab);
  }

  private applySnapshot(
    tab: BrowserTabRecord,
    snapshot: BrowserAutomationSnapshot | BrowserAutomationSnapshotMetadata,
  ) {
    tab.navStatus = navStatusFromSnapshot(snapshot);
    this.touch(tab);
  }

  private async syncTabs(
    chat: BrowserChatState,
    status: BrowserAutomationStatus,
    keepTabId: string | undefined,
  ): Promise<void> {
    if (status.tabs === undefined) return;
    const epoch = this.requireEpoch();
    const seen = new Set<string>();
    for (const summary of status.tabs) {
      if (summary.serverEpoch !== undefined && summary.serverEpoch !== epoch) continue;
      seen.add(summary.tabId);
      if (summary.tabId === keepTabId) continue;
      const existing = chat.tabs.get(summary.tabId);
      if (existing) {
        if (summary.profileId !== undefined) existing.profileId = summary.profileId;
        if (summary.isolationKey !== undefined) existing.isolationKey = summary.isolationKey;
        if (summary.openerTabId !== undefined) existing.openerTabId = summary.openerTabId;
        continue;
      }
      const tab = this.addTab(chat, {
        tabId: summary.tabId,
        agentSessionId: summary.agentSessionId ?? null,
        serverEpoch: epoch,
        navStatus: summary.url
          ? { _tag: "Success", url: summary.url, title: "" }
          : { _tag: "Idle" },
        ...(summary.openerTabId === undefined ? {} : { openerTabId: summary.openerTabId }),
        ...(summary.profileId === undefined ? {} : { profileId: summary.profileId }),
        ...(summary.isolationKey === undefined ? {} : { isolationKey: summary.isolationKey }),
      });
      this.publishOpened(chat, tab);
    }
    for (const tab of [...chat.tabs.values()]) {
      if (tab.tabId === keepTabId || seen.has(tab.tabId)) continue;
      this.detachTab(chat, tab);
    }
  }

  private async invokeHost(
    tab: BrowserTabRecord,
    request: BrowserAutomationRequest,
    options: {
      readonly operation: BrowserAutomationOperation;
      readonly input: unknown;
      readonly agentSessionId: string;
      readonly generation?: number;
      readonly tabId?: string | undefined;
    },
  ): Promise<unknown> {
    const hostRequest: BrowserAutomationRequest = {
      requestId: request.requestId,
      environmentId: tab.environmentId,
      chatId: tab.chatId,
      ...(options.tabId === undefined ? {} : { tabId: options.tabId }),
      ...(request.tabIdExplicit === undefined ? {} : { tabIdExplicit: request.tabIdExplicit }),
      agentSessionId: options.agentSessionId,
      generation: options.generation ?? tab.control.generation,
      serverEpoch: this.requireEpoch(),
      operation: options.operation,
      input: options.input,
      timeoutMs: request.timeoutMs,
    };
    try {
      return await this.hostFor(tab.environmentId).request(hostRequest);
    } catch (error) {
      if (
        error instanceof BrowserHostRemoteError &&
        error._tag === "BrowserAutomationControlInterruptedError"
      ) {
        const reason = remoteControlReason(error.detail);
        throw new BrowserBrokerError(
          errorScopeFromTab(tab, {
            operation: options.operation,
            requestId: request.requestId,
            timeoutMs: request.timeoutMs,
            serverEpoch: hostRequest.serverEpoch,
          }),
          {
            tag: "BrowserAutomationControlInterruptedError",
            message: error.message,
            ...(reason === undefined ? {} : { reason }),
            cause: error,
          },
        );
      }
      if (
        error instanceof BrowserHostUnavailableError ||
        error instanceof BrowserHostSetupRequiredError
      ) {
        throw error;
      }
      throw error;
    }
  }

  private async invokeHostPlain(
    request: BrowserAutomationRequest,
    options: {
      readonly operation: BrowserAutomationOperation;
      readonly input: unknown;
      readonly tabId?: string;
      readonly generation: number;
    },
  ): Promise<unknown> {
    const hostRequest: BrowserAutomationRequest = {
      requestId: request.requestId,
      environmentId: request.environmentId,
      chatId: request.chatId,
      ...(options.tabId === undefined ? {} : { tabId: options.tabId }),
      ...(request.tabIdExplicit === undefined ? {} : { tabIdExplicit: request.tabIdExplicit }),
      agentSessionId: request.agentSessionId,
      generation: options.generation,
      serverEpoch: this.requireEpoch(),
      operation: options.operation,
      input: options.input,
      timeoutMs: request.timeoutMs,
    };
    try {
      return await this.hostFor(request.environmentId).request(hostRequest);
    } catch (error) {
      if (
        error instanceof BrowserHostRemoteError &&
        error._tag === "BrowserAutomationControlInterruptedError"
      ) {
        const reason = remoteControlReason(error.detail);
        throw new BrowserBrokerError(errorScopeFromRequest(request), {
          tag: "BrowserAutomationControlInterruptedError",
          message: error.message,
          ...(reason === undefined ? {} : { reason }),
          cause: error,
        });
      }
      throw error;
    }
  }

  private controlError(
    request: BrowserAutomationRequest,
    error: BrowserControlInterrupted,
  ): BrowserBrokerError {
    return new BrowserBrokerError(errorScopeFromRequest(request), {
      tag: "BrowserAutomationControlInterruptedError",
      message: error.message,
      reason: error.reason,
      cause: error,
    });
  }

  private tabNotFoundError(request: BrowserAutomationRequest): BrowserBrokerError {
    const message = request.tabId
      ? `Browser tab ${request.tabId} was not found for ${request.operation}.`
      : `No active browser tab was found for ${request.operation}. Call browser_open first.`;
    return new BrowserBrokerError(errorScopeFromRequest(request), {
      tag: "BrowserAutomationTabNotFoundError",
      message,
    });
  }

  private ownedTabs(chat: BrowserChatState, agentSessionId: string): BrowserTabRecord[] {
    return [...chat.tabs.values()].filter(
      (tab) => !tab.closing && tab.agentSessionId === agentSessionId,
    );
  }

  private resolveAgentTab(
    chat: BrowserChatState,
    request: BrowserAutomationRequest,
  ): BrowserTabRecord | undefined {
    if (request.tabId !== undefined) {
      const tab = chat.tabs.get(request.tabId);
      if (!tab || tab.closing) return undefined;
      return tab;
    }
    const owned = this.ownedTabs(chat, request.agentSessionId).sort(
      (left, right) => right.updatedAtMs - left.updatedAtMs,
    );
    if (owned.length > 1 && !request.tabIdExplicit) {
      throw new BrowserBrokerError(errorScopeFromRequest(request), {
        tag: "BrowserAutomationControlInterruptedError",
        reason: "tabRequired",
        message:
          "Multiple browser tabs belong to this session. Pass a tabId from browser_open or browser_status tabs.",
      });
    }
    return owned[0];
  }

  private async completeOperation(
    chat: BrowserChatState,
    tab: BrowserTabRecord,
    operation: BrowserAutomationOperation,
    result: unknown,
    options: { readonly silent?: boolean } = {},
  ): Promise<unknown> {
    switch (operation) {
      case "status":
      case "dialog": {
        const status = browserAutomationStatusSchema.parse(result);
        await this.syncTabs(chat, status, tab.tabId);
        this.applyStatus(tab, status);
        if (!options.silent && operation === "dialog") this.publishNavigated(chat, tab);
        return result;
      }
      case "navigate": {
        const status = browserAutomationStatusSchema.parse(result);
        await this.syncTabs(chat, status, tab.tabId);
        this.applyStatus(tab, status);
        if (!options.silent) {
          if (status.loadError) this.publishFailed(chat, tab);
          else this.publishNavigated(chat, tab);
        }
        return result;
      }
      case "resize": {
        const resized = browserAutomationResizeResultSchema.parse(result);
        tab.viewport = resized.setting;
        this.touch(tab);
        if (!options.silent) this.publishResized(chat, tab);
        return result;
      }
      case "setColorScheme": {
        const resized = browserAutomationSetColorSchemeResultSchema.parse(result);
        tab.colorScheme = resized.colorScheme;
        this.touch(tab);
        if (!options.silent) this.publishResized(chat, tab);
        return result;
      }
      case "snapshot": {
        const snapshot = z
          .union([browserAutomationSnapshotSchema, browserAutomationSnapshotMetadataSchema])
          .parse(result);
        this.applySnapshot(tab, snapshot);
        return result;
      }
      default:
        this.touch(tab);
        return result;
    }
  }

  private assertRequestGeneration(tab: BrowserTabRecord, request: BrowserAutomationRequest): void {
    if (request.generation === tab.control.generation) return;
    throw new BrowserBrokerError(errorScopeFromRequest(request), {
      tag: "BrowserAutomationControlInterruptedError",
      reason: "interrupted",
      message: "Browser control changed. Take a fresh snapshot before trying again.",
    });
  }

  private wrapControlError(request: BrowserAutomationRequest, error: unknown): never {
    if (error instanceof BrowserControlInterrupted) throw this.controlError(request, error);
    throw error;
  }

  async request(request: BrowserAutomationRequest): Promise<unknown> {
    const epoch = this.syncEpoch();
    if (request.serverEpoch !== epoch) {
      throw new BrowserBrokerError(errorScopeFromRequest(request), {
        tag: "BrowserAutomationControlInterruptedError",
        reason: "interrupted",
        message: "Browser server epoch changed. Take a fresh snapshot before trying again.",
      });
    }
    const chat = this.chatState(request.environmentId, request.chatId);
    try {
      if (request.operation === "open") return await this.openTab(chat, request);
      const tab = this.resolveAgentTab(chat, request);
      if (!tab) {
        if (request.operation === "status") {
          const result = await this.invokeHostPlain(request, {
            operation: "status",
            input: request.input,
            generation: request.generation,
          });
          const status = browserAutomationStatusSchema.parse(result);
          await this.syncTabs(chat, status, undefined);
          return result;
        }
        throw this.tabNotFoundError(request);
      }
      if (tab.agentSessionId !== null && tab.agentSessionId !== request.agentSessionId) {
        throw new BrowserBrokerError(errorScopeFromRequest(request), {
          tag: "BrowserAutomationControlInterruptedError",
          reason: "agentMismatch",
          message: "This browser tab belongs to another agent session. Open your own tab.",
        });
      }
      if (request.operation === "close") {
        if (tab.agentSessionId === null) {
          throw new BrowserBrokerError(errorScopeFromRequest(request), {
            tag: "BrowserAutomationControlInterruptedError",
            reason: "unclaimedTab",
            message: "This tab has no agent owner. Ask the user to close it in the browser panel.",
          });
        }
        if (tab.control.controller !== null) {
          throw new BrowserBrokerError(errorScopeFromRequest(request), {
            tag: "BrowserAutomationControlInterruptedError",
            reason: "humanControl",
            message: "A human controls this browser tab.",
          });
        }
        await tab.control.agent(request.agentSessionId, async () => {
          this.assertRequestGeneration(tab, request);
          return this.invokeHost(tab, request, {
            operation: "close",
            input: request.input,
            agentSessionId: request.agentSessionId,
            tabId: tab.tabId,
          });
        });
        this.detachTab(chat, tab);
        return {};
      }
      if (
        READ_OPERATIONS.has(request.operation) &&
        !tab.control.agentCanActNow(request.agentSessionId)
      ) {
        this.assertRequestGeneration(tab, request);
        return await tab.control.observe(async () => {
          const result = await this.invokeHost(tab, request, {
            operation: request.operation,
            input: request.input,
            agentSessionId: tab.agentSessionId ?? request.agentSessionId,
            tabId: tab.tabId,
          });
          return this.completeOperation(chat, tab, request.operation, result);
        });
      }
      return await tab.control.agent(request.agentSessionId, async () => {
        this.assertRequestGeneration(tab, request);
        const result = await this.invokeHost(tab, request, {
          operation: request.operation,
          input: request.input,
          agentSessionId: request.agentSessionId,
          tabId: tab.tabId,
        });
        return this.completeOperation(chat, tab, request.operation, result);
      });
    } catch (error) {
      return this.wrapControlError(request, error);
    }
  }

  private async openTab(
    chat: BrowserChatState,
    request: BrowserAutomationRequest,
  ): Promise<BrowserAutomationStatus> {
    const openInput = browserAutomationOpenInputSchema.parse(request.input ?? {});
    const explicitTabId = openInput.tabId ?? request.tabId;
    const reuse = openInput.reuseExistingTab !== false;
    let existing: BrowserTabRecord | undefined;
    if (reuse) {
      if (explicitTabId !== undefined) {
        existing = chat.tabs.get(explicitTabId);
      } else {
        const owned = this.ownedTabs(chat, request.agentSessionId).sort(
          (left, right) => right.updatedAtMs - left.updatedAtMs,
        );
        if (owned.length > 1) {
          throw new BrowserBrokerError(errorScopeFromRequest(request), {
            tag: "BrowserAutomationControlInterruptedError",
            reason: "tabRequired",
            message: "Multiple tabs are open. Pass tabId or reuseExistingTab=false.",
          });
        }
        existing = owned[0];
      }
    }
    if (existing) {
      if (existing.agentSessionId !== request.agentSessionId) {
        throw new BrowserBrokerError(errorScopeFromRequest(request), {
          tag: "BrowserAutomationControlInterruptedError",
          reason: "agentMismatch",
          message: "This browser tab belongs to another agent session. Open your own tab.",
        });
      }
      return await existing.control.agent(request.agentSessionId, async () => {
        this.assertRequestGeneration(existing!, request);
        const result = await this.invokeHost(existing!, request, {
          operation: "open",
          input: request.input,
          agentSessionId: request.agentSessionId,
          tabId: existing!.tabId,
        });
        const status = browserAutomationStatusSchema.parse(result);
        await this.syncTabs(chat, status, existing!.tabId);
        this.applyStatus(existing!, status);
        this.publishNavigated(chat, existing!);
        return status;
      });
    }
    const result = await this.invokeHostPlain(request, {
      operation: "open",
      input: request.input,
      generation: 0,
      ...(request.tabId === undefined ? {} : { tabId: request.tabId }),
    });
    const status = browserAutomationStatusSchema.parse(result);
    if (!status.tabId) {
      throw new BrowserBrokerError(errorScopeFromRequest(request), {
        tag: "BrowserAutomationTabNotFoundError",
        message: "No browser tab was opened.",
      });
    }
    const epoch = this.requireEpoch();
    const summary = status.tabs?.find((candidate) => candidate.tabId === status.tabId);
    const profileId = openInput.profileId ?? summary?.profileId ?? "default";
    let tab = chat.tabs.get(status.tabId);
    if (tab) {
      if (tab.agentSessionId !== request.agentSessionId) {
        throw new BrowserBrokerError(errorScopeFromRequest(request), {
          tag: "BrowserAutomationControlInterruptedError",
          reason: "agentMismatch",
          message: "This browser tab belongs to another agent session. Open your own tab.",
        });
      }
      await this.syncTabs(chat, status, tab.tabId);
      this.applyStatus(tab, status);
      this.publishNavigated(chat, tab);
      return status;
    }
    tab = this.addTab(chat, {
      tabId: status.tabId,
      agentSessionId: request.agentSessionId,
      serverEpoch: epoch,
      navStatus: navStatusFromStatus(status),
      ...(summary?.openerTabId === undefined ? {} : { openerTabId: summary.openerTabId }),
      ...(status.viewportSetting === undefined ? {} : { viewport: status.viewportSetting }),
      profileId,
      ...(summary?.isolationKey !== undefined
        ? { isolationKey: summary.isolationKey }
        : openInput.profileId === undefined || openInput.profileId === "incognito"
          ? { isolationKey: status.tabId }
          : {}),
    });
    this.touch(tab);
    this.publishOpened(chat, tab);
    await this.syncTabs(chat, status, tab.tabId);
    return status;
  }

  subscribe(scope: BrowserChannelScope, listener: (event: BrowserEvent) => void): () => void {
    const chat = this.chatState(scope.environmentId, scope.chatId);
    chat.listeners.add(listener);
    return () => {
      chat.listeners.delete(listener);
    };
  }

  list(input: BrowserChannelScope): BrowserListResult {
    const epoch = this.syncEpoch();
    const chat = this.findChat(input.environmentId, input.chatId);
    const sessions = chat
      ? [...chat.tabs.values()]
          .filter((tab) => !tab.closing && tab.serverEpoch === epoch)
          .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt))
          .map((tab) => this.snapshotOf(tab))
      : [];
    return {
      environmentId: input.environmentId,
      chatId: input.chatId,
      sessions,
      serverEpoch: epoch,
      revision: chat?.revision ?? 0,
    };
  }

  private requireTab(
    scope: BrowserChannelScope,
    tabId: string,
  ): { chat: BrowserChatState; tab: BrowserTabRecord } {
    const chat = this.findChat(scope.environmentId, scope.chatId);
    const tab = chat?.tabs.get(tabId);
    if (!chat || !tab || tab.closing) {
      throw new BrowserControlInterrupted({
        message: "This browser tab is closed. Call browser_open.",
        reason: "closed",
      });
    }
    return { chat, tab };
  }

  async viewerStatus(input: BrowserViewerStatusInput): Promise<BrowserViewerStatusResult> {
    const epoch = this.syncEpoch();
    const chat = this.chatState(input.environmentId, input.chatId);
    const tab = chat.tabs.get(input.tabId);
    if (!tab || tab.closing) {
      throw new BrowserBrokerError(
        {
          operation: "status",
          environmentId: input.environmentId,
          chatId: input.chatId,
          agentSessionId: input.viewerId,
          generation: 0,
          serverEpoch: epoch,
          requestId: newId(ID_PREFIXES.request),
          timeoutMs: HUMAN_ACTION_TIMEOUT_MS,
          tabId: input.tabId,
        },
        {
          tag: "BrowserAutomationTabNotFoundError",
          message: `Browser tab ${input.tabId} was not found for status.`,
        },
      );
    }
    const hostAgent = tab.agentSessionId ?? `viewer:${input.viewerId}`;
    const request: BrowserAutomationRequest = {
      requestId: newId(ID_PREFIXES.request),
      environmentId: tab.environmentId,
      chatId: tab.chatId,
      tabId: tab.tabId,
      agentSessionId: hostAgent,
      generation: tab.control.generation,
      serverEpoch: epoch,
      operation: "status",
      input: {},
      timeoutMs: SNAPSHOT_FRAME_TIMEOUT_MS,
    };
    const raw = await tab.control.observe(() =>
      this.invokeHost(tab, request, {
        operation: "status",
        input: {},
        agentSessionId: hostAgent,
        tabId: tab.tabId,
      }),
    );
    const status = browserAutomationStatusSchema.parse(raw);
    await this.syncTabs(chat, status, tab.tabId);
    tab.navStatus = navStatusFromStatus(status);
    if (status.viewportSetting !== undefined) tab.viewport = status.viewportSetting;
    if (status.colorScheme !== undefined) tab.colorScheme = status.colorScheme;
    const summary = status.tabs?.find((candidate) => candidate.tabId === tab.tabId);
    if (summary?.profileId !== undefined) tab.profileId = summary.profileId;
    if (summary?.isolationKey !== undefined) tab.isolationKey = summary.isolationKey;
    if (summary?.openerTabId !== undefined) tab.openerTabId = summary.openerTabId;
    return {
      status,
      controller:
        tab.control.controller === input.viewerId
          ? "you"
          : tab.control.controller === null
            ? tab.agentSessionId?.startsWith("viewer:")
              ? "idle"
              : "agent"
            : "other",
    };
  }

  async viewerOpen(input: BrowserViewerOpenInput): Promise<BrowserViewerStatusResult> {
    const epoch = this.syncEpoch();
    const chat = this.chatState(input.environmentId, input.chatId);
    const openInput = browserAutomationOpenInputSchema.parse(input.input ?? {});
    const hostAgent = `viewer:${input.viewerId}`;
    const request: BrowserAutomationRequest = {
      requestId: newId(ID_PREFIXES.request),
      environmentId: input.environmentId,
      chatId: input.chatId,
      ...(openInput.tabId === undefined ? {} : { tabId: openInput.tabId }),
      agentSessionId: hostAgent,
      generation: 0,
      serverEpoch: epoch,
      operation: "open",
      input: openInput,
      timeoutMs: HUMAN_ACTION_TIMEOUT_MS,
    };
    const raw = await this.invokeHostPlain(request, {
      operation: "open",
      input: openInput,
      generation: 0,
      ...(openInput.tabId === undefined ? {} : { tabId: openInput.tabId }),
    });
    const status = browserAutomationStatusSchema.parse(raw);
    if (!status.tabId) {
      throw new BrowserBrokerError(errorScopeFromRequest(request), {
        tag: "BrowserAutomationTabNotFoundError",
        message: "No browser tab was opened.",
      });
    }
    const summary = status.tabs?.find((candidate) => candidate.tabId === status.tabId);
    let tab = chat.tabs.get(status.tabId);
    if (!tab) {
      tab = this.addTab(chat, {
        tabId: status.tabId,
        agentSessionId: hostAgent,
        serverEpoch: epoch,
        navStatus: navStatusFromStatus(status),
        ...(summary?.openerTabId === undefined ? {} : { openerTabId: summary.openerTabId }),
        ...(status.viewportSetting === undefined ? {} : { viewport: status.viewportSetting }),
        profileId: summary?.profileId ?? "default",
        ...(summary?.isolationKey === undefined ? {} : { isolationKey: summary.isolationKey }),
      });
      this.touch(tab);
      this.publishOpened(chat, tab);
    } else {
      this.applyStatus(tab, status);
      this.publishNavigated(chat, tab);
    }
    await this.syncTabs(chat, status, tab.tabId);
    return {
      status,
      controller:
        tab.control.controller === input.viewerId
          ? "you"
          : tab.control.controller === null
            ? "idle"
            : "other",
    };
  }

  async take(input: BrowserTakeInput): Promise<BrowserSessionSnapshot> {
    this.syncEpoch();
    const { tab } = this.requireTab(input, input.tabId);
    await tab.control.take(input.viewerId);
    return this.snapshotOf(tab);
  }

  async release(input: BrowserReleaseInput): Promise<BrowserSessionSnapshot> {
    this.syncEpoch();
    const { tab } = this.requireTab(input, input.tabId);
    await tab.control.release(input.viewerId);
    return this.snapshotOf(tab);
  }

  async disconnectViewer(viewerId: string, scope?: BrowserChannelScope): Promise<void> {
    try {
      this.syncEpoch();
    } catch {
      return;
    }
    const pending: Promise<void>[] = [];
    for (const chat of this.chats.values()) {
      if (
        scope !== undefined &&
        (chat.environmentId !== scope.environmentId || chat.chatId !== scope.chatId)
      )
        continue;
      for (const tab of chat.tabs.values()) {
        if (tab.control.controller !== viewerId) continue;
        pending.push(tab.control.disconnect(viewerId).catch(() => {}));
      }
    }
    await Promise.all(pending);
  }

  async humanAction(input: BrowserHumanActionInput): Promise<unknown> {
    const epoch = this.syncEpoch();
    const chat = this.chatState(input.environmentId, input.chatId);
    const tab = chat.tabs.get(input.tabId);
    const timeoutMs = input.timeoutMs ?? HUMAN_ACTION_TIMEOUT_MS;
    if (!tab || tab.closing) {
      const scope: BrowserRequestScope = {
        operation: input.operation,
        environmentId: input.environmentId,
        chatId: input.chatId,
        agentSessionId: input.viewerId,
        generation: 0,
        serverEpoch: epoch,
        requestId: input.requestId,
        timeoutMs,
        tabId: input.tabId,
      };
      throw new BrowserBrokerError(scope, {
        tag: "BrowserAutomationTabNotFoundError",
        message: `Browser tab ${input.tabId} was not found for ${input.operation}.`,
      });
    }
    const request: BrowserAutomationRequest = {
      requestId: input.requestId,
      environmentId: input.environmentId,
      chatId: input.chatId,
      tabId: tab.tabId,
      agentSessionId: tab.agentSessionId ?? `viewer:${input.viewerId}`,
      generation: tab.control.generation,
      serverEpoch: epoch,
      operation: input.operation,
      input: input.input,
      timeoutMs,
    };
    if (tab.control.controller !== input.viewerId) {
      throw new BrowserBrokerError(
        errorScopeFromTab(tab, {
          operation: input.operation,
          requestId: input.requestId,
          timeoutMs,
          serverEpoch: epoch,
          agentSessionId: request.agentSessionId,
        }),
        {
          tag: "BrowserAutomationControlInterruptedError",
          reason: "humanControl",
          message: "You do not control this browser tab.",
        },
      );
    }
    const hostAgent = tab.agentSessionId ?? request.agentSessionId;
    try {
      if (input.operation === "close") {
        await tab.control.human(input.viewerId, async () =>
          this.invokeHost(tab, request, {
            operation: "close",
            input: input.input,
            agentSessionId: hostAgent,
            tabId: tab.tabId,
          }),
        );
        this.detachTab(chat, tab);
        return {};
      }
      return await tab.control.human(input.viewerId, async () => {
        const result = await this.invokeHost(tab, request, {
          operation: input.operation,
          input: input.input,
          agentSessionId: hostAgent,
          tabId: tab.tabId,
        });
        return this.completeOperation(chat, tab, input.operation, result);
      });
    } catch (error) {
      return this.wrapControlError(request, error);
    }
  }

  async captureFrame(input: {
    readonly environmentId: string;
    readonly chatId: string;
    readonly viewerId: string;
    readonly tabId?: string;
  }): Promise<BrowserFrame | null> {
    const epoch = this.syncEpoch();
    const chat = this.findChat(input.environmentId, input.chatId);
    if (!chat) return null;
    const tab =
      input.tabId !== undefined
        ? chat.tabs.get(input.tabId)
        : [...chat.tabs.values()]
            .filter((candidate) => !candidate.closing)
            .sort((left, right) => right.updatedAtMs - left.updatedAtMs)[0];
    if (!tab || tab.closing) return null;
    const hostAgent = tab.agentSessionId ?? input.viewerId;
    const request: BrowserAutomationRequest = {
      requestId: newId(ID_PREFIXES.request),
      environmentId: tab.environmentId,
      chatId: tab.chatId,
      tabId: tab.tabId,
      tabIdExplicit: true,
      agentSessionId: hostAgent,
      generation: tab.control.generation,
      serverEpoch: epoch,
      operation: "snapshot",
      input: { pixelsRequired: true },
      timeoutMs: SNAPSHOT_FRAME_TIMEOUT_MS,
    };
    const run = async () => {
      const raw = await this.invokeHost(tab, request, {
        operation: "snapshot",
        input: { pixelsRequired: true },
        agentSessionId: hostAgent,
        tabId: tab.tabId,
      });
      return browserAutomationSnapshotSchema.parse(raw);
    };
    try {
      const snapshot = await tab.control.observe(run);
      this.applySnapshot(tab, snapshot);
      return {
        environmentId: tab.environmentId,
        chatId: tab.chatId,
        tabId: tab.tabId as BrowserTabId,
        agentSessionId: tab.agentSessionId,
        generation: tab.control.generation,
        serverEpoch: epoch,
        updatedAt: tab.updatedAt,
        url: snapshot.url,
        title: snapshot.title,
        loading: snapshot.loading,
        screenshot: {
          mimeType: "image/png",
          data: snapshot.screenshot.data,
          width: snapshot.screenshot.width,
          height: snapshot.screenshot.height,
        },
      };
    } catch (error) {
      if (error instanceof BrowserControlInterrupted || error instanceof BrowserBrokerError)
        return null;
      throw error;
    }
  }

  private async sweepIdle(): Promise<void> {
    let epoch: string;
    try {
      epoch = this.syncEpoch();
    } catch {
      return;
    }
    const nowMs = this.now();
    for (const chat of [...this.chats.values()]) {
      for (const tab of [...chat.tabs.values()]) {
        if (tab.closing || tab.control.controller !== null) continue;
        if (nowMs - tab.updatedAtMs < this.idleMs) continue;
        await this.reclaimTab(chat, tab, epoch);
      }
    }
  }

  async reclaimIdleNow(): Promise<void> {
    await this.sweepIdle();
  }

  private async reclaimTab(
    chat: BrowserChatState,
    tab: BrowserTabRecord,
    epoch: string,
  ): Promise<void> {
    if (tab.closing) return;
    const request: BrowserAutomationRequest = {
      requestId: newId(ID_PREFIXES.request),
      environmentId: tab.environmentId,
      chatId: tab.chatId,
      tabId: tab.tabId,
      agentSessionId: tab.agentSessionId ?? "server-idle",
      generation: tab.control.generation,
      serverEpoch: epoch,
      operation: "close",
      input: {},
      timeoutMs: 5_000,
    };
    try {
      const closed = await tab.control.system(async () => {
        if (tab.closing || tab.control.controller !== null) return false;
        if (this.now() - tab.updatedAtMs < this.idleMs) return false;
        try {
          await this.invokeHost(tab, request, {
            operation: "close",
            input: {},
            agentSessionId: tab.agentSessionId ?? "server-idle",
            tabId: tab.tabId,
          });
        } catch {}
        return true;
      });
      if (closed) this.detachTab(chat, tab);
    } catch {}
  }

  async closeChat(input: BrowserChannelScope): Promise<void> {
    try {
      this.syncEpoch();
    } catch {}
    const chat = this.findChat(input.environmentId, input.chatId);
    if (!chat) return;
    for (const tab of [...chat.tabs.values()]) this.detachTab(chat, tab);
  }

  async closeEnvironment(environmentId: string): Promise<void> {
    try {
      this.syncEpoch();
    } catch {}
    for (const chat of this.chats.values()) {
      if (chat.environmentId !== environmentId) continue;
      for (const tab of [...chat.tabs.values()]) this.detachTab(chat, tab);
    }
    const hosts = this.hosts.get(environmentId);
    this.hosts.delete(environmentId);
    if (hosts) {
      await Promise.allSettled([...hosts].map((host) => host.close?.()));
    }
  }

  async close(): Promise<void> {
    clearInterval(this.idleTimer);
    for (const chat of this.chats.values()) {
      for (const tab of [...chat.tabs.values()]) this.detachTab(chat, tab);
      chat.listeners.clear();
    }
    const hosts = [...this.hosts.values()].flatMap((set) => [...set]);
    this.hosts.clear();
    await Promise.allSettled(hosts.map((host) => host.close?.()));
  }
}
