import { describe, expect, it } from "vite-plus/test";
import * as contracts from "../src/contracts";
import {
  BROWSER_AUTOMATION_CONTROL_REASONS,
  BROWSER_AUTOMATION_ERROR_TAGS,
  BROWSER_AUTOMATION_SERVER_OPERATIONS,
  BROWSER_AUTOMATION_V1_OPERATIONS,
  BROWSER_RECORDING_MAX_BYTES,
  BROWSER_RECORDING_STOP_TIMEOUT_MS,
  BROWSER_VIEWPORT_MAX_AREA,
  BROWSER_HOST_CAPABILITY_REASONS,
  BROWSER_HOST_CAPABILITY_STATES,
  BROWSER_HOST_PROTOCOL_VERSION,
  BROWSER_HOST_SETUP_CLOSE_CODE,
  BROWSER_HOST_UNAVAILABLE_CLOSE_CODE,
  BUILT_IN_BROWSER_PROFILES,
  DEFAULT_BROWSER_PROFILE_ID,
  INCOGNITO_BROWSER_PROFILE_ID,
  browserAutomationActInputSchema,
  browserAutomationActInputSchemas,
  browserAutomationClickInputSchema,
  browserAutomationColorSchemeSchema,
  browserAutomationControlInterruptedErrorSchema,
  browserAutomationErrorMessage,
  browserAutomationErrorSchema,
  browserAutomationEvaluateInputSchema,
  browserAutomationExecutionErrorSchema,
  browserAutomationHostFocusSchema,
  browserAutomationHostSchema,
  browserAutomationInvalidSelectorErrorSchema,
  browserAutomationNavigateInputSchema,
  browserAutomationNoAvailableHostErrorSchema,
  browserAutomationOpenInputSchema,
  browserAutomationOperationSchema,
  browserAutomationPressInputSchema,
  browserAutomationProfileSchema,
  browserAutomationRecordingDeadlineExpiredErrorSchema,
  browserAutomationRecordingTransferErrorSchema,
  browserAutomationRequestSchema,
  browserAutomationResizeInputSchema,
  browserAutomationResponseSchema,
  browserAutomationResultTooLargeErrorSchema,
  browserAutomationScrollInputSchema,
  browserAutomationSelectInputSchema,
  browserAutomationSnapshotMetadataSchema,
  browserAutomationSnapshotSchema,
  browserAutomationStatusSchema,
  browserAutomationUploadInputSchema,
  browserAutomationStreamEventSchema,
  browserAutomationTargetNotEditableErrorSchema,
  browserAutomationTimeoutErrorSchema,
  browserAutomationUnavailableErrorSchema,
  browserAutomationWaitForInputSchema,
  browserHostBrowserArtifactSchema,
  browserHostCapabilitySchema,
  browserHostHelloSchema,
  browserHostInstallManifestSchema,
  browserHostSetupSchema,
  browserErrorSchema,
  browserListResultSchema,
  browserProfileSchema,
  browserSearchEngineSchema,
  browserSessionSnapshotSchema,
  browserTabIdSchema,
  browserTitleSchema,
  browserUrlSchema,
  browserViewportDimensionSchema,
  browserViewportSettingSchema,
  browserViewportSizeSchema,
  browserZoomFactorSchema,
  browserChatIdSchema,
  isBuiltInBrowserProfileId,
  resolveBrowserProfiles,
  findBrowserProfile,
  truncateBrowserTitle,
} from "../src/contracts";
import { ID_PREFIXES } from "../src/contracts/ids";

const environmentId = `env_${"a".repeat(8)}`;
const chatId = `cnv_${"b".repeat(8)}`;
const collabId = `clb_${"b".repeat(8)}`;
const tabId = `btb_${"c".repeat(8)}`;
const otherTabId = `btb_${"d".repeat(8)}`;
const agentSessionId = "agent-session-1";
const serverEpoch = "epoch-1";
const generation = 0;

const context = {
  environmentId,
  chatId,
  tabId,
  agentSessionId,
  generation,
  serverEpoch,
};

const snapshot = {
  ...context,
  url: "https://example.com/",
  title: "Example",
  loading: false,
  visibleText: "Example page",
  accessibilityTree: [{ role: "WebArea", name: "Example" }],
  consoleEntries: [],
  networkEntries: [],
  actionTimeline: [],
  screenshot: {
    mimeType: "image/png",
    data: "iVBORw0KGgo=",
    width: 800,
    height: 600,
  },
};

const scope = {
  operation: "click",
  environmentId,
  chatId,
  agentSessionId,
  generation,
  serverEpoch,
};

const requestFields = {
  ...scope,
  clientId: "client-1",
  connectionId: "conn-1",
  requestId: "req-1",
  tabId,
  timeoutMs: 5_000,
};

const remoteFields = {
  remoteTag: "BrowserAutomationExecutionError",
  remoteMessageLength: 12,
  remoteDetailKind: "object" as const,
  cause: "remote failure",
};

describe("browser contracts", () => {
  it("exports the browser contract family and uses an app id for tab ids", () => {
    expect(ID_PREFIXES.browserTab).toBe("btb");
    expect(contracts.browserAutomationErrorSchema).toBe(browserAutomationErrorSchema);
    expect(contracts.browserHostInstallManifestSchema).toBe(browserHostInstallManifestSchema);
    expect(browserTabIdSchema.parse(tabId)).toBe(tabId);
    expect(browserTabIdSchema.parse(`btb_${"a".repeat(16)}`)).toBe(`btb_${"a".repeat(16)}`);
    for (const invalid of ["tab_1", `btb_${"g".repeat(8)}`, "btb_abcd", "btb_", "btb_1234567"]) {
      expect(() => browserTabIdSchema.parse(invalid), invalid).toThrow();
    }
    expect(browserChatIdSchema.parse(collabId)).toBe(collabId);
    expect(browserChatIdSchema.parse(chatId)).toBe(chatId);
    expect(() => browserChatIdSchema.parse(tabId)).toThrow();
  });

  it("resolves built-in and user browser profiles without duplicates", () => {
    expect(BUILT_IN_BROWSER_PROFILES.map((profile) => profile.id)).toEqual([
      DEFAULT_BROWSER_PROFILE_ID,
      INCOGNITO_BROWSER_PROFILE_ID,
    ]);
    expect(isBuiltInBrowserProfileId("default")).toBe(true);
    expect(isBuiltInBrowserProfileId("work")).toBe(false);

    const userProfiles = [
      browserProfileSchema.parse({ id: "default", name: "Mine", kind: "incognito" }),
      browserProfileSchema.parse({ id: "work", name: "Work", kind: "incognito" }),
      browserProfileSchema.parse({ id: "work", name: "Duplicate", kind: "persistent" }),
      browserProfileSchema.parse({ id: "incognito", name: "Other", kind: "persistent" }),
      browserProfileSchema.parse({ id: "play", name: "Play", kind: "persistent" }),
    ];
    const resolved = resolveBrowserProfiles(userProfiles);
    expect(resolved.map((profile) => profile.id)).toEqual(["default", "incognito", "work", "play"]);
    expect(resolved[0]).toEqual(BUILT_IN_BROWSER_PROFILES[0]);
    expect(resolved[1]).toEqual(BUILT_IN_BROWSER_PROFILES[1]);
    expect(resolved[2]?.kind).toBe("persistent");
    expect(findBrowserProfile(resolved, "work")?.name).toBe("Work");
    expect(findBrowserProfile(resolved, undefined)).toBeUndefined();
    expect(findBrowserProfile(resolved, "missing")).toBeUndefined();

    expect(() =>
      browserProfileSchema.parse({ id: "bad\nid", name: "Bad", kind: "persistent" }),
    ).toThrow();
    expect(() =>
      browserProfileSchema.parse({ id: "work", name: "x".repeat(49), kind: "persistent" }),
    ).toThrow();
    expect(() =>
      browserProfileSchema.parse({ id: "work", name: "Work", kind: "ephemeral" }),
    ).toThrow();
  });

  it("enforces URL, viewport, zoom, and title limits", () => {
    expect(browserUrlSchema.parse(` https://example.com/${"a".repeat(2_000)} `)).toContain(
      "https://example.com/",
    );
    expect(() => browserUrlSchema.parse("x".repeat(2_049))).toThrow();
    expect(() => browserUrlSchema.parse("   ")).toThrow();

    expect(browserViewportDimensionSchema.parse(240)).toBe(240);
    expect(browserViewportDimensionSchema.parse(3840)).toBe(3840);
    expect(() => browserViewportDimensionSchema.parse(239)).toThrow();
    expect(() => browserViewportDimensionSchema.parse(3841)).toThrow();
    expect(() => browserViewportDimensionSchema.parse(800.5)).toThrow();

    expect(browserViewportSizeSchema.parse({ width: 800, height: 600 })).toEqual({
      width: 800,
      height: 600,
    });
    expect(() => browserViewportSizeSchema.parse({ width: 3000, height: 3000 })).toThrow();
    expect(BROWSER_VIEWPORT_MAX_AREA).toBe(3840 * 2160);
    expect(browserViewportSettingSchema.parse({ _tag: "fill" })).toEqual({ _tag: "fill" });
    expect(
      browserViewportSettingSchema.parse({ _tag: "freeform", width: 800, height: 600 }),
    ).toEqual({ _tag: "freeform", width: 800, height: 600 });
    expect(
      browserViewportSettingSchema.parse({
        _tag: "preset",
        width: 375,
        height: 667,
        presetId: "iphone-se",
      }),
    ).toEqual({ _tag: "preset", width: 375, height: 667, presetId: "iphone-se" });
    expect(() =>
      browserViewportSettingSchema.parse({ _tag: "freeform", width: 3000, height: 3000 }),
    ).toThrow();

    expect(browserZoomFactorSchema.parse(1)).toBe(1);
    expect(browserZoomFactorSchema.parse(0.5)).toBe(0.5);
    expect(() => browserZoomFactorSchema.parse(1.15)).toThrow();
    expect(() => browserZoomFactorSchema.parse("100%")).toThrow();

    expect(browserTitleSchema.parse("x".repeat(512))).toHaveLength(512);
    expect(() => browserTitleSchema.parse("x".repeat(513))).toThrow();
    expect(truncateBrowserTitle("x".repeat(600))).toHaveLength(512);
    expect(truncateBrowserTitle("🇺🇸".repeat(130))).toHaveLength(512);
  });

  it("validates session snapshots, list results, events, and browser errors", () => {
    const parsed = browserSessionSnapshotSchema.parse({
      ...context,
      navStatus: {
        _tag: "Success",
        url: "https://example.com/",
        title: "Example",
      },
      canGoBack: false,
      canGoForward: false,
      viewport: { _tag: "fill" },
      colorScheme: "system",
      zoomFactor: 1,
      profileId: "default",
      runtime: "server",
      headless: true,
      openerTabId: otherTabId,
      updatedAt: "2026-01-01T00:00:00Z",
    });
    expect(parsed.tabId).toBe(tabId);
    expect(parsed.agentSessionId).toBe(agentSessionId);

    expect(() =>
      browserSessionSnapshotSchema.parse({
        environmentId,
        chatId,
        tabId,
        agentSessionId,
        generation,
        navStatus: { _tag: "Idle" },
        canGoBack: false,
        canGoForward: false,
        updatedAt: "2026-01-01T00:00:00Z",
      }),
    ).toThrow();
    expect(() =>
      browserSessionSnapshotSchema.parse({ ...parsed, navStatus: { _tag: "Broken" } }),
    ).toThrow();
    expect(() =>
      browserSessionSnapshotSchema.parse({
        ...parsed,
        navStatus: {
          _tag: "LoadFailed",
          url: "https://example.com/",
          title: "Example",
          code: -2,
          description: "failed",
          download: { id: "dl-1", fileName: "file.zip" },
        },
      }),
    ).not.toThrow();

    expect(
      browserListResultSchema.parse({
        environmentId,
        chatId,
        sessions: [],
        serverEpoch,
        revision: 0,
      }),
    ).toMatchObject({ revision: 0 });

    expect(
      contracts.browserEventSchema.parse({
        ...context,
        type: "opened",
        snapshot: parsed,
        createdAt: "2026-01-01T00:00:00Z",
        revision: 1,
      }),
    ).toMatchObject({ type: "opened" });
    expect(
      contracts.browserEventSchema.parse({
        ...context,
        type: "closed",
        createdAt: "2026-01-01T00:00:00Z",
        revision: 2,
      }),
    ).toMatchObject({ type: "closed" });

    expect(
      browserErrorSchema.parse({
        _tag: "BrowserSessionLookupError",
        chatId,
        tabId,
      }),
    ).toMatchObject({ _tag: "BrowserSessionLookupError" });
    expect(
      browserErrorSchema.parse({
        _tag: "BrowserInvalidUrlError",
        inputLength: 5,
        reason: "parse",
        cause: new Error("parse failed"),
      }),
    ).toMatchObject({ _tag: "BrowserInvalidUrlError" });
    expect(browserErrorSchema.parse({ _tag: "BrowserControlRequiredError", tabId })).toMatchObject({
      _tag: "BrowserControlRequiredError",
    });
    expect(() => browserErrorSchema.parse({ _tag: "PreviewError" })).toThrow();

    expect(() => browserSearchEngineSchema.parse("custom-unknown")).toThrow();
  });

  it("validates browser operations and navigate targets", () => {
    expect(BROWSER_AUTOMATION_V1_OPERATIONS).toEqual([
      "status",
      "open",
      "navigate",
      "snapshot",
      "click",
      "type",
      "press",
      "scroll",
      "evaluate",
      "waitFor",
      "recordingStart",
      "recordingStop",
    ]);
    expect(BROWSER_AUTOMATION_SERVER_OPERATIONS).toEqual([
      ...BROWSER_AUTOMATION_V1_OPERATIONS,
      "resize",
      "setColorScheme",
      "dialog",
      "close",
      "upload",
      "hover",
      "select",
      "drag",
    ]);
    for (const operation of BROWSER_AUTOMATION_SERVER_OPERATIONS) {
      expect(browserAutomationOperationSchema.parse(operation)).toBe(operation);
    }
    expect(() => browserAutomationOperationSchema.parse("preview_open")).toThrow();

    expect(browserAutomationNavigateInputSchema.parse({ url: "https://example.com" })).toEqual({
      url: "https://example.com",
    });
    expect(
      browserAutomationNavigateInputSchema.parse({
        target: { kind: "environment-port", port: 3_000 },
      }),
    ).toEqual({ target: { kind: "environment-port", port: 3_000 } });
    expect(
      browserAutomationNavigateInputSchema.parse({
        target: {
          kind: "environment-port",
          port: 65_535,
          protocol: "https",
          path: "/health",
        },
        readiness: "domContentLoaded",
        timeoutMs: 60_000,
      }),
    ).toMatchObject({ target: { port: 65_535, protocol: "https", path: "/health" } });
    expect(() =>
      browserAutomationNavigateInputSchema.parse({
        url: "https://example.com",
        target: { kind: "environment-port", port: 3_000 },
      }),
    ).toThrow();
    expect(() => browserAutomationNavigateInputSchema.parse({})).toThrow();
    for (const target of [
      { kind: "environment-port", port: 0 },
      { kind: "environment-port", port: 65_536 },
      { kind: "environment-port", port: 3_000, protocol: "ftp" },
      { kind: "environment-port", port: 3_000, extra: true },
      { kind: "url", url: "   " },
      { kind: "url", url: "x".repeat(2_049) },
    ]) {
      expect(
        () => browserAutomationNavigateInputSchema.parse({ target }),
        JSON.stringify(target),
      ).toThrow();
    }
    expect(() =>
      browserAutomationNavigateInputSchema.parse({
        url: "https://example.com",
        timeoutMs: 60_001,
      }),
    ).toThrow();
  });

  it("validates open, resize, and page action refinements", () => {
    expect(
      browserAutomationOpenInputSchema.parse({
        url: "https://example.com",
        profileId: " work ",
      }),
    ).toEqual({ url: "https://example.com", profileId: "work" });
    expect(() =>
      browserAutomationOpenInputSchema.parse({ tabId, reuseExistingTab: false }),
    ).toThrow();
    expect(() =>
      browserAutomationOpenInputSchema.parse({ tabId, reuseExistingTab: true }),
    ).not.toThrow();
    expect(() =>
      browserAutomationOpenInputSchema.parse({ url: `https://example.com/${"a".repeat(2_048)}` }),
    ).toThrow();
    expect(() => browserAutomationOpenInputSchema.parse({ profileId: "x".repeat(65) })).toThrow();
    for (const profileId of ["a\u0000b", "a\u001fb", "a\u007fb", "a\u009fb"]) {
      expect(() => browserAutomationOpenInputSchema.parse({ profileId })).toThrow();
    }

    expect(browserAutomationResizeInputSchema.parse({ mode: "fill" })).toEqual({ mode: "fill" });
    expect(
      browserAutomationResizeInputSchema.parse({ mode: "freeform", width: 800, height: 600 }),
    ).toEqual({ mode: "freeform", width: 800, height: 600 });
    expect(
      browserAutomationResizeInputSchema.parse({ mode: "preset", preset: "iphone-se" }),
    ).toEqual({ mode: "preset", preset: "iphone-se" });
    for (const input of [
      { mode: "fill", width: 800 },
      { mode: "freeform", width: 800 },
      { mode: "freeform", width: 800, height: 600, preset: "iphone-se" },
      { mode: "preset" },
      { mode: "preset", preset: "iphone-se", width: 800 },
      { mode: "freeform", width: 3000, height: 3000 },
      { mode: "freeform", width: 800, height: 600, orientation: "portrait" },
    ]) {
      expect(
        () => browserAutomationResizeInputSchema.parse(input),
        JSON.stringify(input),
      ).toThrow();
    }

    expect(browserAutomationClickInputSchema.parse({ x: 1, y: 2 })).toEqual({ x: 1, y: 2 });
    expect(
      browserAutomationClickInputSchema.parse({
        selector: "#button",
        button: "left",
        clickCount: 3,
        timeoutMs: 60_000,
      }),
    ).toMatchObject({ selector: "#button", clickCount: 3 });
    for (const input of [
      { x: 1 },
      { locator: "@e1", selector: "#button" },
      {},
      { selector: "#button", clickCount: 4 },
      { selector: "#button", button: "back" },
      { selector: "#button", timeoutMs: 0 },
    ]) {
      expect(() => browserAutomationClickInputSchema.parse(input), JSON.stringify(input)).toThrow();
    }

    expect(
      browserAutomationSelectInputSchema.parse({ locator: "@select", values: ["a", "b"] }),
    ).toEqual({ locator: "@select", values: ["a", "b"] });
    expect(() => browserAutomationSelectInputSchema.parse({ values: ["a"] })).toThrow();
    expect(() =>
      browserAutomationSelectInputSchema.parse({
        selector: "#select",
        locator: "@select",
        values: [],
      }),
    ).toThrow();
    expect(() =>
      browserAutomationSelectInputSchema.parse({
        locator: "@select",
        values: Array(101).fill("x"),
      }),
    ).toThrow();

    expect(browserAutomationScrollInputSchema.parse({ deltaY: 100 })).toEqual({ deltaY: 100 });
    expect(() => browserAutomationScrollInputSchema.parse({})).toThrow();
    expect(() => browserAutomationScrollInputSchema.parse({ deltaX: 1, deltaY: 2 })).not.toThrow();
    expect(() =>
      browserAutomationScrollInputSchema.parse({ locator: "@e", selector: "#e", deltaY: 1 }),
    ).toThrow();
    expect(() => browserAutomationScrollInputSchema.parse({ deltaX: Number.NaN })).toThrow();

    expect(browserAutomationWaitForInputSchema.parse({ text: "  ready  " })).toEqual({
      text: "  ready  ",
    });
    expect(browserAutomationWaitForInputSchema.parse({ urlIncludes: "/done" })).toEqual({
      urlIncludes: "/done",
    });
    expect(() => browserAutomationWaitForInputSchema.parse({})).toThrow();
    expect(() => browserAutomationWaitForInputSchema.parse({ text: "   " })).toThrow();
    expect(() =>
      browserAutomationWaitForInputSchema.parse({ selector: "#e", locator: "@e" }),
    ).toThrow();

    expect(() =>
      browserAutomationEvaluateInputSchema.parse({ expression: " ".repeat(3) }),
    ).toThrow();
    expect(
      browserAutomationEvaluateInputSchema.parse({ expression: "1 + 1", awaitPromise: false }),
    ).toEqual({ expression: "1 + 1", awaitPromise: false });
    expect(() =>
      browserAutomationEvaluateInputSchema.parse({ expression: "x".repeat(64_001) }),
    ).toThrow();

    expect(browserAutomationPressInputSchema.parse({ key: " " })).toEqual({ key: " " });
    expect(
      browserAutomationPressInputSchema.parse({
        key: "Enter",
        modifiers: ["Control", "Shift"],
      }),
    ).toEqual({ key: "Enter", modifiers: ["Control", "Shift"] });
    expect(() => browserAutomationPressInputSchema.parse({ key: "" })).toThrow();
    expect(() =>
      browserAutomationPressInputSchema.parse({ key: "a", modifiers: ["Super"] }),
    ).toThrow();

    expect(Object.keys(browserAutomationActInputSchemas).sort()).toEqual([
      "click",
      "drag",
      "hover",
      "press",
      "scroll",
      "select",
      "type",
      "upload",
    ]);
    expect(
      browserAutomationActInputSchema.parse({ action: "click", locator: "@e1" }),
    ).toMatchObject({
      action: "click",
      locator: "@e1",
    });
    expect(() => browserAutomationActInputSchema.parse({ action: "close" })).toThrow();
    expect(() =>
      browserAutomationActInputSchemas.click.parse({ locator: "@e1", text: "unexpected" }),
    ).toThrow();

    expect(browserAutomationColorSchemeSchema.parse("dark")).toBe("dark");
    expect(() => browserAutomationColorSchemeSchema.parse("auto")).toThrow();
    expect(
      browserAutomationProfileSchema.parse({ id: "work", name: "Work", incognito: false }),
    ).toEqual({ id: "work", name: "Work", incognito: false });
  });

  it("validates status, snapshot, and request/host flow shapes with context", () => {
    const status = browserAutomationStatusSchema.parse({
      environmentId,
      chatId,
      agentSessionId: null,
      serverEpoch,
      available: true,
      visible: true,
      notVisibleReason: "hidden",
      profileWarning: "profile fallback",
      tabId,
      url: "https://example.com/",
      title: "Example",
      loading: false,
      loadError: { url: "https://example.com/", code: -2, description: "failed" },
      control: { owner: "agent", ownedByCaller: true, generation },
      dialog: null,
      viewportSetting: { _tag: "fill" },
      viewport: { width: 800, height: 600 },
      fileChooser: null,
      downloads: [
        {
          fileName: "file.zip",
          path: "/tmp/file.zip",
          sizeBytes: 10,
          url: "https://example.com/file.zip",
          completedAt: "2026-01-01T00:00:00Z",
        },
      ],
      tabs: [
        {
          tabId: otherTabId,
          url: null,
          openerTabId: tabId,
          owner: "unclaimed",
          ownedByCaller: false,
          visible: false,
          profileId: "default",
          agentSessionId: "other-session",
          generation: 1,
          serverEpoch,
          isolationKey: "partition-1",
        },
      ],
      profiles: [{ id: "default", name: "Default" }],
      defaultProfileId: "default",
    });
    expect(status.agentSessionId).toBeNull();
    expect(status.control?.owner).toBe("agent");
    expect(() =>
      browserAutomationStatusSchema.parse({
        environmentId,
        chatId,
        serverEpoch,
        available: true,
        visible: true,
        tabId: null,
        url: null,
        title: null,
        loading: false,
      }),
    ).toThrow();
    expect(() =>
      browserAutomationStatusSchema.parse({ ...status, defaultProfileId: "bad\nid" }),
    ).toThrow();

    expect(browserAutomationSnapshotSchema.parse(snapshot)).toMatchObject({
      tabId,
      generation,
      serverEpoch,
    });
    expect(
      browserAutomationSnapshotSchema.parse({
        ...snapshot,
        fullScreenshot: { data: "AA==", width: 1600, height: 1200 },
        loadError: { url: "https://example.com/", code: -2, description: "failed" },
      }),
    ).toMatchObject({ fullScreenshot: { width: 1600, height: 1200 } });
    expect(() =>
      browserAutomationSnapshotSchema.parse({
        ...snapshot,
        screenshot: { ...snapshot.screenshot, mimeType: "image/jpeg" },
      }),
    ).toThrow();
    const { tabId: _missingTabId, ...withoutTabId } = snapshot;
    void _missingTabId;
    expect(() => browserAutomationSnapshotSchema.parse(withoutTabId)).toThrow();
    const metadata = browserAutomationSnapshotMetadataSchema.parse({
      ...snapshot,
      screenshot: { width: 800, height: 600 },
    });
    expect(metadata.screenshot).toEqual({ width: 800, height: 600 });

    expect(
      browserAutomationRequestSchema.parse({
        requestId: "req-1",
        environmentId,
        chatId,
        tabId,
        tabIdExplicit: true,
        agentSessionId,
        generation,
        serverEpoch,
        operation: "snapshot",
        input: {},
        timeoutMs: 5_000,
      }),
    ).toMatchObject({ operation: "snapshot", tabIdExplicit: true });
    expect(() =>
      browserAutomationRequestSchema.parse({
        requestId: "req-1",
        environmentId,
        chatId,
        generation,
        serverEpoch,
        operation: "snapshot",
        input: {},
        timeoutMs: 5_000,
      }),
    ).toThrow();

    expect(browserAutomationHostSchema.parse({ clientId: "client-1", environmentId })).toEqual({
      clientId: "client-1",
      environmentId,
    });
    expect(
      browserAutomationHostSchema.parse({
        clientId: "client-1",
        environmentId,
        supportedOperations: ["status", "open"],
      }),
    ).toMatchObject({ supportedOperations: ["status", "open"] });
    expect(
      browserAutomationHostFocusSchema.parse({
        clientId: "client-1",
        environmentId,
        connectionId: "conn-1",
        focused: true,
        liveTabs: [{ chatId, tabId, visible: true, agentSessionId, generation, serverEpoch }],
      }),
    ).toMatchObject({ focused: true });

    expect(
      browserAutomationStreamEventSchema.parse({ type: "connected", connectionId: "conn-1" }),
    ).toEqual({ type: "connected", connectionId: "conn-1" });
    expect(
      browserAutomationStreamEventSchema.parse({
        type: "request",
        connectionId: "conn-1",
        request: {
          requestId: "req-1",
          environmentId,
          chatId,
          agentSessionId,
          generation,
          serverEpoch,
          operation: "status",
          input: {},
          timeoutMs: 5_000,
        },
      }),
    ).toMatchObject({ type: "request" });
    expect(
      browserAutomationResponseSchema.parse({
        clientId: "client-1",
        connectionId: "conn-1",
        requestId: "req-1",
        ok: true,
        result: { available: true },
      }),
    ).toMatchObject({ ok: true });
    expect(() =>
      browserAutomationResponseSchema.parse({
        clientId: "client-1",
        connectionId: "conn-1",
        requestId: "req-1",
        ok: false,
        error: { _tag: "BrowserAutomationExecutionError", message: "failed" },
      }),
    ).not.toThrow();
  });

  it("parses the control reasons and automation error union without legacy preview names", () => {
    expect(BROWSER_AUTOMATION_CONTROL_REASONS).toEqual([
      "agentMismatch",
      "unclaimedTab",
      "humanControl",
      "tabRequired",
      "closed",
      "interrupted",
      "dialogPending",
      "tabLimit",
    ]);
    expect(BROWSER_RECORDING_STOP_TIMEOUT_MS).toBe(120_000);
    expect(BROWSER_RECORDING_MAX_BYTES).toBe(50 * 1024 * 1024);
    expect(BROWSER_AUTOMATION_ERROR_TAGS).toHaveLength(17);
    for (const tag of BROWSER_AUTOMATION_ERROR_TAGS) {
      expect(tag.startsWith("BrowserAutomation")).toBe(true);
      expect(tag.toLowerCase()).not.toContain("preview");
    }

    const noHost = browserAutomationNoAvailableHostErrorSchema.parse({
      _tag: "BrowserAutomationNoAvailableHostError",
      ...scope,
      timeoutMs: 5_000,
      remoteTag: "NoHost",
      remoteMessageLength: 4,
    });
    expect(browserAutomationErrorMessage(noHost)).toContain("No browser automation host");
    expect(browserAutomationErrorMessage(noHost)).toContain("environment");
    expect(browserAutomationErrorMessage(noHost).toLowerCase()).not.toContain("preview");

    const timeout = browserAutomationTimeoutErrorSchema.parse({
      _tag: "BrowserAutomationTimeoutError",
      ...requestFields,
      ...remoteFields,
      pendingStages: ["metrics", "screenshot"],
      reason: "page busy",
    });
    expect(browserAutomationErrorMessage(timeout)).toContain("metrics, screenshot");
    expect(() =>
      browserAutomationTimeoutErrorSchema.parse({
        _tag: "BrowserAutomationTimeoutError",
        ...requestFields,
        pendingStages: ["unknown-stage"],
      }),
    ).toThrow();

    const invalidSelector = browserAutomationInvalidSelectorErrorSchema.parse({
      _tag: "BrowserAutomationInvalidSelectorError",
      ...requestFields,
      ...remoteFields,
      selectorKind: "locator",
      selectorLength: 12,
      staleRef: true,
    });
    expect(browserAutomationErrorMessage(invalidSelector)).toContain("fresh snapshot");
    expect(
      browserAutomationTargetNotEditableErrorSchema.parse({
        _tag: "BrowserAutomationTargetNotEditableError",
        ...requestFields,
        ...remoteFields,
        selectorKind: "focused-element",
      })._tag,
    ).toBe("BrowserAutomationTargetNotEditableError");
    expect(
      browserAutomationResultTooLargeErrorSchema.parse({
        _tag: "BrowserAutomationResultTooLargeError",
        ...requestFields,
        ...remoteFields,
        maximumBytes: 1_024,
      }).maximumBytes,
    ).toBe(1_024);
    expect(
      browserAutomationControlInterruptedErrorSchema.parse({
        _tag: "BrowserAutomationControlInterruptedError",
        ...requestFields,
        ...remoteFields,
        reason: "humanControl",
      }).reason,
    ).toBe("humanControl");
    expect(
      browserAutomationExecutionErrorSchema.parse({
        _tag: "BrowserAutomationExecutionError",
        ...requestFields,
        ...remoteFields,
        reason: "boom",
      }).reason,
    ).toBe("boom");

    const unavailable = browserAutomationUnavailableErrorSchema.parse({
      _tag: "BrowserAutomationUnavailableError",
      capability: "browser",
      environmentId,
      chatId,
    });
    expect(unavailable.capability).toBe("browser");
    const unavailableMessage = browserAutomationErrorMessage(unavailable);
    expect(unavailableMessage).toContain("Browser tools are off");
    expect(unavailableMessage).not.toContain("MCP");

    for (const error of [
      { _tag: "BrowserAutomationRecordingTransferError", chatId },
      { _tag: "BrowserAutomationRecordingTooLargeError", chatId },
      { _tag: "BrowserAutomationRecordingDeadlineExpiredError", chatId },
    ]) {
      expect(browserAutomationErrorSchema.parse(error)).toMatchObject({ _tag: error._tag });
    }
    expect(
      browserAutomationRecordingTransferErrorSchema.parse({
        _tag: "BrowserAutomationRecordingTransferError",
        chatId,
        cause: new Error("failed"),
      }),
    ).toMatchObject({ chatId });
    expect(() =>
      browserAutomationRecordingDeadlineExpiredErrorSchema.parse({
        _tag: "BrowserAutomationRecordingDeadlineExpiredError",
        chatId,
        extra: true,
      }),
    ).toThrow();

    expect(browserAutomationErrorSchema.parse(timeout)).toMatchObject(timeout);
    expect(browserAutomationErrorSchema.parse(invalidSelector)).toMatchObject(invalidSelector);
    expect(() =>
      browserAutomationErrorSchema.parse({ ...requestFields, _tag: "PreviewError" }),
    ).toThrow();
    expect(() =>
      browserAutomationErrorMessage({
        ...unavailable,
        _tag: "BrowserAutomationUnavailableError",
      }),
    ).not.toThrow();
  });

  it("validates host capability, manifest, handshake, and setup shapes", () => {
    expect(BROWSER_HOST_PROTOCOL_VERSION).toBe(1);
    expect(BROWSER_HOST_CAPABILITY_STATES).toEqual([
      "ready",
      "missing",
      "installing",
      "unavailable",
    ]);
    expect(BROWSER_HOST_CAPABILITY_REASONS).toContain("not_installed");
    expect(BROWSER_HOST_SETUP_CLOSE_CODE).toBe(4503);
    expect(BROWSER_HOST_UNAVAILABLE_CLOSE_CODE).toBe(4500);

    expect(
      browserHostCapabilitySchema.parse({ state: "ready", reason: null, message: null }),
    ).toEqual({ state: "ready", reason: null, message: null });
    expect(
      browserHostCapabilitySchema.parse({
        state: "missing",
        reason: "not_installed",
        message: "Install the browser host.",
      }),
    ).toMatchObject({ state: "missing", reason: "not_installed" });
    expect(
      browserHostCapabilitySchema.parse({
        state: "installing",
        reason: "install_in_progress",
        message: "Installing.",
      }),
    ).toMatchObject({ state: "installing" });
    for (const reason of [
      "install_failed",
      "missing_libraries",
      "sandbox_unavailable",
      "checksum_mismatch",
      "protocol_mismatch",
      "version_mismatch",
      "start_failed",
      "crashed",
      "unhealthy",
    ]) {
      expect(
        browserHostCapabilitySchema.parse({
          state: "unavailable",
          reason,
          message: "Unavailable.",
        }),
      ).toMatchObject({ state: "unavailable", reason });
    }
    for (const capability of [
      { state: "ready", reason: "not_installed", message: null },
      { state: "ready", reason: null, message: "Ready." },
      { state: "missing", reason: "crashed", message: "Missing." },
      { state: "missing", reason: "not_installed", message: null },
      { state: "missing", reason: "not_installed", message: "x".repeat(501) },
      { state: "installing", reason: "install_failed", message: "Installing." },
      { state: "unavailable", reason: "not_installed", message: "Unavailable." },
      { state: "unavailable", reason: "crashed", message: "  " },
      { state: "unknown", reason: null, message: null },
    ]) {
      expect(
        () => browserHostCapabilitySchema.parse(capability),
        JSON.stringify(capability),
      ).toThrow();
    }

    const artifact = {
      platform: "darwin",
      arch: "arm64",
      version: "1.2.3",
      url: "https://downloads.example.com/browser-darwin-arm64.zip",
      sha256: "a".repeat(64),
    };
    const manifest = {
      protocolVersion: 1,
      hostPackage: {
        version: "1.0.0",
        url: "https://downloads.example.com/host.zip",
        sha256: "b".repeat(64),
      },
      browsers: [
        artifact,
        {
          ...artifact,
          platform: "linux",
          arch: "x64",
          url: "http://downloads.example.com/browser-linux-x64.zip",
        },
      ],
    };
    expect(browserHostInstallManifestSchema.parse(manifest)).toMatchObject({
      protocolVersion: 1,
      browsers: [{ platform: "darwin" }, { platform: "linux" }],
    });
    expect(
      browserHostBrowserArtifactSchema.parse({
        ...artifact,
        platform: "win32",
        arch: "x64",
      }),
    ).toMatchObject({ platform: "win32", arch: "x64" });
    for (const invalid of [
      { ...manifest, browsers: [artifact, artifact] },
      { ...manifest, browsers: [] },
      { ...manifest, browsers: Array(7).fill(artifact) },
      { ...manifest, protocolVersion: 0 },
      { ...manifest, hostPackage: { ...manifest.hostPackage, sha256: "A".repeat(64) } },
      { ...manifest, hostPackage: { ...manifest.hostPackage, sha256: "a".repeat(63) } },
      { ...manifest, hostPackage: { ...manifest.hostPackage, url: "ftp://example.com/a.zip" } },
      { ...manifest, browsers: [{ ...artifact, platform: "freebsd" }] },
      { ...manifest, browsers: [{ ...artifact, arch: "ia32" }] },
      { ...manifest, hostPackage: { ...manifest.hostPackage, version: "" } },
      { ...manifest, extra: true },
    ]) {
      expect(
        () => browserHostInstallManifestSchema.parse(invalid),
        JSON.stringify(invalid),
      ).toThrow();
    }

    const hello = {
      protocolVersion: 1,
      environmentId,
      hostVersion: "1.0.0",
      browserVersion: "1.2.3",
      platform: "darwin",
      arch: "arm64",
      serverEpoch,
      supportedOperations: ["status", "open"],
    };
    expect(browserHostHelloSchema.parse(hello)).toMatchObject({ environmentId });
    expect(browserHostHelloSchema.parse({ ...hello, serverEpoch: undefined })).toMatchObject({
      protocolVersion: 1,
      environmentId,
    });
    for (const invalid of [
      { ...hello, protocolVersion: 0 },
      { ...hello, platform: "freebsd" },
      { ...hello, arch: "ia32" },
      { ...hello, supportedOperations: ["status", "status"] },
      {
        ...hello,
        supportedOperations: Array(BROWSER_AUTOMATION_SERVER_OPERATIONS.length + 1).fill("status"),
      },
      { ...hello, environmentId: "bad id" },
      { ...hello, extra: true },
    ]) {
      expect(() => browserHostHelloSchema.parse(invalid), JSON.stringify(invalid)).toThrow();
    }

    expect(
      browserHostSetupSchema.parse({ need: "sandbox", command: "install browser sandbox" }),
    ).toMatchObject({ need: "sandbox" });
    expect(browserHostSetupSchema.parse({ need: "libraries", command: "" })).toEqual({
      need: "libraries",
      command: "",
    });
    expect(() => browserHostSetupSchema.parse({ need: "unknown", command: "x" })).toThrow();
    expect(() => browserHostSetupSchema.parse({ need: "libraries", command: 42 })).toThrow();
  });
});

describe("browser upload input", () => {
  it("accepts either environment paths or file payloads, but not both", () => {
    expect(browserAutomationUploadInputSchema.parse({ paths: ["/tmp/a.txt"] })).toMatchObject({
      paths: ["/tmp/a.txt"],
    });
    expect(
      browserAutomationUploadInputSchema.parse({
        files: [{ name: "a.txt", mimeType: "text/plain", dataBase64: "YQ==" }],
      }),
    ).toMatchObject({ files: [{ name: "a.txt" }] });
    expect(browserAutomationUploadInputSchema.safeParse({}).success).toBe(false);
    expect(
      browserAutomationUploadInputSchema.safeParse({
        paths: ["/tmp/a.txt"],
        files: [{ name: "a.txt", dataBase64: "YQ==" }],
      }).success,
    ).toBe(false);
    expect(
      browserAutomationUploadInputSchema.safeParse({
        files: [{ name: "a.txt", dataBase64: "not-base64!" }],
      }).success,
    ).toBe(false);
  });
});
