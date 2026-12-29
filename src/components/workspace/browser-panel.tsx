import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Circle,
  Copy,
  Crosshair,
  Download,
  Maximize2,
  Minimize2,
  Monitor,
  MousePointer2,
  PanelRightClose,
  PlugZap,
  Power,
  RefreshCw,
  Square,
  Upload,
} from "lucide-react";
import { cn } from "cn";
import type {
  BrowserAppearancePreference,
  BrowserEvent,
  BrowserListResult,
  BrowserSessionSnapshot,
  BrowserViewportPresetId,
} from "../../contracts/browser";
import type { BrowserAutomationStatus } from "../../contracts/browser-automation";
import type { AppResult } from "../../contracts/result";
import { browserEnvironmentFn } from "../../server/functions/browser";
import { useChatBrowserMaximize, useChatBrowserTab, useChatSidePane } from "../chat/chat-search";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { SidePaneTabs } from "./side-pane-tabs";

type BrowserController = "agent" | "you" | "other" | "idle";
type BrowserFrameView = {
  readonly tabId: string;
  readonly generation: number;
  readonly url: string;
  readonly title: string;
  readonly loading: boolean;
  readonly screenshot: {
    readonly mimeType: string;
    readonly data: string;
    readonly width: number;
    readonly height: number;
  };
};
type ViewerStatus = { status: BrowserAutomationStatus; controller: BrowserController };
type PickedElement = { tag: string; text: string; selector: string };

const VIEWPORT_PRESETS: ReadonlyArray<[BrowserViewportPresetId, string]> = [
  ["iphone-se", "iPhone SE"],
  ["iphone-xr", "iPhone XR"],
  ["iphone-12-pro", "iPhone 12 Pro"],
  ["iphone-14-pro-max", "iPhone 14 Pro Max"],
  ["pixel-7", "Pixel 7"],
  ["samsung-galaxy-s8-plus", "Galaxy S8+"],
  ["samsung-galaxy-s20-ultra", "Galaxy S20 Ultra"],
  ["ipad-mini", "iPad mini"],
  ["ipad-air", "iPad Air"],
  ["ipad-pro", "iPad Pro"],
  ["surface-pro-7", "Surface Pro 7"],
  ["surface-duo", "Surface Duo"],
  ["galaxy-z-fold-5", "Galaxy Z Fold 5"],
  ["asus-zenbook-fold", "Asus Zenbook Fold"],
  ["samsung-galaxy-a51-71", "Galaxy A51/71"],
  ["nest-hub", "Nest Hub"],
  ["nest-hub-max", "Nest Hub Max"],
];

const APPEARANCES: ReadonlyArray<[BrowserAppearancePreference, string]> = [
  ["system", "跟随系统"],
  ["light", "浅色"],
  ["dark", "深色"],
];

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function parseFrame(raw: unknown): BrowserFrameView | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Partial<BrowserFrameView>;
  if (
    typeof value.tabId !== "string" ||
    typeof value.url !== "string" ||
    typeof value.title !== "string" ||
    typeof value.screenshot !== "object" ||
    value.screenshot === null ||
    typeof value.screenshot.data !== "string"
  )
    return null;
  return value as BrowserFrameView;
}

function parseViewerStatus(raw: unknown): ViewerStatus | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Partial<ViewerStatus>;
  if (typeof value.controller !== "string" || typeof value.status !== "object") return null;
  return value as ViewerStatus;
}

function pickerExpression(x: number, y: number) {
  return `(() => {
    const el = document.elementFromPoint(${x}, ${y});
    if (!el) return null;
    const part = (node) => {
      if (node.id) return '#' + CSS.escape(node.id);
      const classes = typeof node.className === 'string' ? node.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2) : [];
      return node.tagName.toLowerCase() + classes.map((c) => '.' + CSS.escape(c)).join('');
    };
    const path = [];
    let cursor = el;
    for (let depth = 0; cursor && cursor.nodeType === 1 && depth < 5; depth += 1) {
      path.unshift(part(cursor));
      if (cursor.id) break;
      cursor = cursor.parentElement;
    }
    return {
      tag: el.tagName.toLowerCase(),
      text: (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().slice(0, 180),
      selector: path.join(' > '),
    };
  })()`;
}

export function BrowserPanel({
  projectId,
  chatId,
  onClose,
}: {
  projectId: string;
  chatId: string;
  onClose: () => void;
}) {
  const { pane, setPane } = useChatSidePane(projectId, chatId);
  const { maximized, setMaximized } = useChatBrowserMaximize(projectId, chatId);
  const { tabId: storedTabId, selectTab: storeTabId } = useChatBrowserTab(projectId, chatId);
  const [environmentId, setEnvironmentId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<BrowserSessionSnapshot[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(storedTabId ?? null);
  const [frame, setFrame] = useState<BrowserFrameView | null>(null);
  const [viewer, setViewer] = useState<ViewerStatus | null>(null);
  const [connected, setConnected] = useState(false);
  const [environmentError, setEnvironmentError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [picked, setPicked] = useState<PickedElement | null>(null);
  const [picking, setPicking] = useState(false);
  const [recordStartedAt, setRecordStartedAt] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [address, setAddress] = useState("");
  const [addressDirty, setAddressDirty] = useState(false);
  const [dialogPrompt, setDialogPrompt] = useState("");
  const [viewportMode, setViewportMode] = useState<"fill" | "preset" | "freeform">("fill");
  const [preset, setPreset] = useState<BrowserViewportPresetId>("iphone-14-pro-max");
  const [orientation, setOrientation] = useState<"portrait" | "landscape">("portrait");
  const [customWidth, setCustomWidth] = useState("1280");
  const [customHeight, setCustomHeight] = useState("800");
  const [appearance, setAppearance] = useState<BrowserAppearancePreference>("system");
  const [creatingTab, setCreatingTab] = useState(false);
  const frameAreaRef = useRef<HTMLDivElement | null>(null);
  const statusInFlight = useRef(false);
  const lastDownloadKey = useRef<string | null>(null);
  const addressDirtyRef = useRef(false);
  const dialogPromptKey = useRef<string | null>(null);
  const viewportSettingKey = useRef<string | null>(null);
  addressDirtyRef.current = addressDirty;

  useEffect(() => {
    let cancelled = false;
    void browserEnvironmentFn({ data: { projectId } })
      .then((result: AppResult<{ environmentId: string }>) => {
        if (cancelled) return;
        if (result.ok) setEnvironmentId(result.data.environmentId);
        else setEnvironmentError(result.error.message);
      })
      .catch((error: unknown) => {
        if (!cancelled)
          setEnvironmentError(error instanceof Error ? error.message : "无法读取环境");
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const activeSession = useMemo(
    () => sessions.find((session) => session.tabId === activeTabId),
    [activeTabId, sessions],
  );
  const status = viewer?.status ?? null;
  const controller = viewer?.controller ?? "idle";
  const canControl = controller === "you";
  const sessionUrl =
    activeSession && activeSession.navStatus._tag !== "Idle" ? activeSession.navStatus.url : null;
  const activeUrl = status?.url ?? sessionUrl ?? frame?.url ?? "";
  const dialog = status?.dialog ?? null;
  const fileChooser = status?.fileChooser ?? null;
  const recording = status?.recording ?? recordStartedAt !== null;

  useEffect(() => {
    if (storedTabId && storedTabId !== activeTabId) setActiveTabId(storedTabId);
  }, [activeTabId, storedTabId]);

  useEffect(() => {
    if (!addressDirtyRef.current) setAddress(activeUrl);
  }, [activeUrl]);

  useEffect(() => {
    if (activeSession?.colorScheme) setAppearance(activeSession.colorScheme);
    const setting = status?.viewportSetting ?? activeSession?.viewport;
    if (!setting) return;
    const key = `${activeTabId ?? ""}:${JSON.stringify(setting)}`;
    if (viewportSettingKey.current === key) return;
    viewportSettingKey.current = key;
    if (setting._tag === "fill") setViewportMode("fill");
    else if (setting._tag === "preset") {
      setViewportMode("preset");
      setPreset(setting.presetId);
      setOrientation(setting.height >= setting.width ? "portrait" : "landscape");
    } else {
      setViewportMode("freeform");
      setCustomWidth(String(setting.width));
      setCustomHeight(String(setting.height));
    }
  }, [activeSession?.colorScheme, activeSession?.viewport, activeTabId, status?.viewportSetting]);

  useEffect(() => {
    if (!recording) {
      setRecordStartedAt(null);
      setElapsed(0);
      return;
    }
    if (recordStartedAt === null) setRecordStartedAt(performance.now());
    const timer = setInterval(
      () =>
        setElapsed(Math.floor((performance.now() - (recordStartedAt ?? performance.now())) / 1000)),
      1000,
    );
    return () => clearInterval(timer);
  }, [recordStartedAt, recording]);

  const postCommand = useCallback(
    async (payload: Record<string, unknown>, options: { quiet?: boolean } = {}) => {
      if (!environmentId) return null;
      try {
        const response = await fetch("/api/browser/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ environmentId, chatId, ...payload }),
        });
        const result = (await response.json()) as AppResult<unknown>;
        if (!result.ok) {
          if (!options.quiet) setActionError(result.error.message);
          return result;
        }
        if (!options.quiet) setActionError(null);
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : "浏览器请求失败";
        if (!options.quiet) setActionError(message);
        return { ok: false as const, error: { code: "internal" as const, message, requestId: "" } };
      }
    },
    [chatId, environmentId],
  );

  const refreshStatus = useCallback(async () => {
    if (!environmentId || !activeTabId || statusInFlight.current) return;
    statusInFlight.current = true;
    try {
      const result = await postCommand({ tabId: activeTabId, action: "status" }, { quiet: true });
      if (result?.ok) {
        const parsed = parseViewerStatus(result.data);
        if (parsed) {
          setViewer(parsed);
          setStatusError(null);
          if (parsed.status.recording) {
            setRecordStartedAt((current) => current ?? performance.now());
          }
          const downloads = parsed.status.downloads ?? [];
          const latest = downloads[downloads.length - 1];
          if (latest) {
            const key = `${latest.completedAt}:${latest.fileName}`;
            if (lastDownloadKey.current !== null && lastDownloadKey.current !== key) {
              setNotice(`下载完成：${latest.fileName}（${formatBytes(latest.sizeBytes)}）`);
            }
            lastDownloadKey.current = key;
          }
          if (parsed.status.dialog) {
            const key =
              parsed.status.dialog.dialogId ??
              `${parsed.status.dialog.type}:${parsed.status.dialog.message}`;
            if (dialogPromptKey.current !== key) {
              dialogPromptKey.current = key;
              setDialogPrompt(parsed.status.dialog.defaultValue);
            }
          } else {
            dialogPromptKey.current = null;
          }
        }
      } else if (result && !result.ok) {
        setStatusError(result.error.message);
      }
    } finally {
      statusInFlight.current = false;
    }
  }, [activeTabId, environmentId, postCommand]);

  useEffect(() => {
    if (!environmentId || !activeTabId) {
      setViewer(null);
      return;
    }
    void refreshStatus();
    const timer = setInterval(() => void refreshStatus(), 900);
    return () => clearInterval(timer);
  }, [activeTabId, environmentId, refreshStatus]);

  useEffect(() => {
    if (!environmentId) return;
    const params = new URLSearchParams({ environmentId, chatId });
    if (activeTabId) params.set("tabId", activeTabId);
    const source = new EventSource(`/api/browser/events?${params.toString()}`);
    source.onopen = () => setConnected(true);
    source.onerror = () => setConnected(false);
    const onReady = (rawEvent: Event) => {
      const message = rawEvent as MessageEvent<string>;
      try {
        const ready = JSON.parse(message.data) as BrowserListResult;
        setSessions(ready.sessions);
        const wanted = activeTabId;
        const next =
          (wanted && ready.sessions.some((session) => session.tabId === wanted)
            ? wanted
            : ready.sessions[ready.sessions.length - 1]?.tabId) ?? null;
        if (!wanted || wanted !== next) {
          setActiveTabId(next);
          storeTabId(next ?? undefined);
        }
      } catch {
        setActionError("浏览器事件数据无效");
      }
    };
    const onBrowser = (rawEvent: Event) => {
      const message = rawEvent as MessageEvent<string>;
      try {
        const event = JSON.parse(message.data) as BrowserEvent;
        if (event.type === "closed") {
          setSessions((current) => {
            const next = current.filter((session) => session.tabId !== event.tabId);
            if (event.tabId === activeTabId) {
              const fallback = next[next.length - 1]?.tabId ?? null;
              setActiveTabId(fallback);
              storeTabId(fallback ?? undefined);
            }
            return next;
          });
          if (event.tabId === activeTabId) setFrame(null);
          return;
        }
        if (event.type === "opened" || event.type === "navigated" || event.type === "resized") {
          setSessions((current) => {
            const rest = current.filter((session) => session.tabId !== event.tabId);
            return [...rest, event.snapshot];
          });
        }
        if (event.type === "failed") {
          setSessions((current) =>
            current.map((session) =>
              session.tabId === event.tabId
                ? {
                    ...session,
                    navStatus: {
                      _tag: "LoadFailed" as const,
                      url: event.url,
                      title: event.title,
                      code: event.code,
                      description: event.description,
                    },
                  }
                : session,
            ),
          );
        }
      } catch {
        setActionError("浏览器事件数据无效");
      }
    };
    const onFrame = (rawEvent: Event) => {
      const message = rawEvent as MessageEvent<string>;
      try {
        const next = parseFrame(JSON.parse(message.data));
        if (next && (!activeTabId || next.tabId === activeTabId)) setFrame(next);
      } catch {}
    };
    const onInvalidate = () => {
      setFrame(null);
      void refreshStatus();
    };
    source.addEventListener("ready", onReady);
    source.addEventListener("browser", onBrowser);
    source.addEventListener("frame", onFrame);
    source.addEventListener("invalidate", onInvalidate);
    return () => source.close();
  }, [activeTabId, chatId, environmentId, refreshStatus, storeTabId]);

  const runAction = useCallback(
    async (
      operation: string,
      input: unknown,
      options: { timeoutMs?: number; successNotice?: string } = {},
    ) => {
      if (!activeTabId) return null;
      setBusy(true);
      try {
        const result = await postCommand({
          tabId: activeTabId,
          action: "input",
          operation,
          input,
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        });
        if (result?.ok) {
          if (options.successNotice) setNotice(options.successNotice);
          void refreshStatus();
        }
        return result;
      } finally {
        setBusy(false);
      }
    },
    [activeTabId, postCommand, refreshStatus],
  );

  const takeControl = useCallback(async () => {
    if (!activeTabId) return;
    setBusy(true);
    const result = await postCommand({ tabId: activeTabId, action: "take" });
    setBusy(false);
    if (result?.ok) {
      setNotice("你已接管浏览器控制");
      void refreshStatus();
    }
  }, [activeTabId, postCommand, refreshStatus]);

  const releaseControl = useCallback(async () => {
    if (!activeTabId) return;
    setBusy(true);
    const result = await postCommand({ tabId: activeTabId, action: "release" });
    setBusy(false);
    if (result?.ok) {
      setNotice("已交还浏览器控制给 Agent");
      void refreshStatus();
    }
  }, [activeTabId, postCommand, refreshStatus]);

  const navigateTo = useCallback(
    async (value: string) => {
      const url = value.trim();
      if (!url || !activeTabId) return;
      setAddressDirty(false);
      const result = await runAction("navigate", { url }, { timeoutMs: 30000 });
      if (result?.ok) setAddress(url);
    },
    [activeTabId, runAction],
  );

  const reload = useCallback(async () => {
    if (!canControl || !activeUrl) return;
    if (activeUrl === "about:blank") return;
    await runAction("navigate", { url: activeUrl }, { timeoutMs: 30000 });
  }, [activeUrl, canControl, runAction]);

  const goHistory = useCallback(
    async (direction: "back" | "forward") => {
      if (!canControl) return;
      await runAction("evaluate", {
        expression: `window.history.${direction}()`,
        awaitPromise: false,
      });
    },
    [canControl, runAction],
  );

  const applyViewport = useCallback(async () => {
    if (!canControl) return;
    if (viewportMode === "fill") {
      await runAction("resize", { mode: "fill" });
      return;
    }
    if (viewportMode === "preset") {
      await runAction("resize", { mode: "preset", preset, orientation });
      return;
    }
    const width = Number(customWidth);
    const height = Number(customHeight);
    if (!Number.isInteger(width) || !Number.isInteger(height)) {
      setActionError("宽度和高度必须是整数");
      return;
    }
    await runAction("resize", { mode: "freeform", width, height });
  }, [canControl, customHeight, customWidth, orientation, preset, runAction, viewportMode]);

  const pointFromEvent = useCallback(
    (event: { clientX: number; clientY: number }) => {
      const image = frameAreaRef.current?.querySelector("img");
      if (!image || !frame) return null;
      const rect = image.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return null;
      return {
        x: ((event.clientX - rect.left) / rect.width) * frame.screenshot.width,
        y: ((event.clientY - rect.top) / rect.height) * frame.screenshot.height,
      };
    },
    [frame],
  );

  const clickFrame = useCallback(
    async (event: React.MouseEvent<HTMLDivElement>, button: "left" | "right" | "middle") => {
      if (!canControl || !frame || dialog) return;
      const point = pointFromEvent(event);
      if (!point) return;
      event.preventDefault();
      frameAreaRef.current?.focus({ preventScroll: true });
      if (picking && button === "left") {
        setPicking(false);
        setBusy(true);
        try {
          const result = await runAction("evaluate", {
            expression: pickerExpression(point.x, point.y),
            awaitPromise: true,
          });
          if (result?.ok && result.data && typeof result.data === "object") {
            const info = result.data as Partial<PickedElement>;
            setPicked({
              tag: String(info.tag ?? "element"),
              text: String(info.text ?? ""),
              selector: String(info.selector ?? ""),
            });
            setNotice("已选中页面元素");
          }
        } finally {
          setBusy(false);
        }
        return;
      }
      await runAction("click", {
        x: point.x,
        y: point.y,
        button,
        clickCount: 1,
      });
    },
    [canControl, dialog, frame, picking, pointFromEvent, runAction],
  );

  const onWheel = useCallback(
    (event: React.WheelEvent<HTMLDivElement>) => {
      if (!canControl || dialog) return;
      event.preventDefault();
      void runAction("scroll", {
        deltaX: event.deltaX,
        deltaY: event.deltaY,
      });
    },
    [canControl, dialog, runAction],
  );

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (!canControl || dialog) return;
      if (event.nativeEvent.isComposing) return;
      const modifiers: Array<"Alt" | "Control" | "Meta" | "Shift"> = [];
      if (event.altKey) modifiers.push("Alt");
      if (event.ctrlKey) modifiers.push("Control");
      if (event.metaKey) modifiers.push("Meta");
      if (event.shiftKey) modifiers.push("Shift");
      const specialKeys = new Set([
        "Enter",
        "Backspace",
        "Tab",
        "Escape",
        "Delete",
        "ArrowLeft",
        "ArrowRight",
        "ArrowUp",
        "ArrowDown",
        "Home",
        "End",
        "PageUp",
        "PageDown",
      ]);
      if (specialKeys.has(event.key)) {
        event.preventDefault();
        void runAction("press", { key: event.key, ...(modifiers.length ? { modifiers } : {}) });
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) {
        if (event.key.length === 1) {
          event.preventDefault();
          void runAction("press", {
            key: event.key.toLowerCase(),
            modifiers,
          });
        }
        return;
      }
      if (event.key.length === 1) {
        event.preventDefault();
        void runAction("type", { text: event.key });
      }
    },
    [canControl, dialog, runAction],
  );

  const onFileChosen = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const files = [...(event.target.files ?? [])];
      event.target.value = "";
      if (files.length === 0 || !activeTabId) return;
      setBusy(true);
      try {
        const payload = await Promise.all(
          files.map(async (file) => ({
            name: file.name,
            mimeType: file.type || "application/octet-stream",
            dataBase64: await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => {
                if (typeof reader.result !== "string") {
                  reject(new Error("文件读取失败"));
                  return;
                }
                resolve(reader.result.slice(reader.result.indexOf(",") + 1));
              };
              reader.onerror = () => reject(reader.error ?? new Error("无法读取文件"));
              reader.readAsDataURL(file);
            }),
          })),
        );
        const result = await runAction(
          "upload",
          { files: payload },
          { successNotice: "文件已提交" },
        );
        if (result?.ok) await refreshStatus();
      } catch (error) {
        setActionError(error instanceof Error ? error.message : "文件读取失败");
      } finally {
        setBusy(false);
      }
    },
    [activeTabId, refreshStatus, runAction],
  );

  const resolveDialog = useCallback(
    async (accept: boolean) => {
      if (!dialog) return;
      await runAction("dialog", {
        accept,
        ...(dialog.type === "prompt" ? { promptText: dialogPrompt } : {}),
        ...(dialog.dialogId ? { dialogId: dialog.dialogId } : {}),
        ...(dialog.authChallengeId ? { authChallengeId: dialog.authChallengeId } : {}),
      });
    },
    [dialog, dialogPrompt, runAction],
  );

  const startOrStopRecording = useCallback(async () => {
    if (!canControl) return;
    if (recording) {
      const result = await runAction("recordingStop", {}, { timeoutMs: 60000 });
      if (result?.ok && result.data && typeof result.data === "object") {
        const artifact = result.data as { path?: string; sizeBytes?: number };
        setNotice(
          `录制已保存：${artifact.path ?? "已完成"}${artifact.sizeBytes ? `（${formatBytes(artifact.sizeBytes)}）` : ""}`,
        );
        setRecordStartedAt(null);
      }
      return;
    }
    const result = await runAction("recordingStart", {});
    if (result?.ok) {
      setRecordStartedAt(performance.now());
      setNotice("开始录制浏览器");
    }
  }, [canControl, recording, runAction]);

  const createBlankTab = useCallback(async () => {
    if (!environmentId) return;
    setCreatingTab(true);
    try {
      const result = await postCommand({
        action: "open",
        input: { open: true, reuseExistingTab: false },
      });
      if (result?.ok) {
        const opened = parseViewerStatus(result.data);
        const openedTabId = opened?.status.tabId ?? null;
        if (openedTabId) {
          setFrame(null);
          setViewer(opened);
          setActiveTabId(openedTabId);
          storeTabId(openedTabId);
        }
        setNotice("已打开新标签页，接管控制后即可输入网址");
        void refreshStatus();
      }
    } finally {
      setCreatingTab(false);
    }
  }, [environmentId, postCommand, refreshStatus, storeTabId]);

  const controllerLabel =
    controller === "you"
      ? "你正在控制"
      : controller === "other"
        ? "另一窗口正在控制"
        : controller === "idle"
          ? "未接管"
          : "Agent 控制中";

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="browser-panel">
      <header className="flex min-h-15.25 items-center gap-2 border-b border-border px-5 max-desktop:min-h-19 max-desktop:px-3 max-desktop:py-3.5">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="返回聊天"
          title="返回聊天"
          onClick={onClose}
          className="hidden max-desktop:inline-flex"
        >
          <Icon as={ArrowLeft} />
        </Button>
        <SidePaneTabs pane={pane} onChange={setPane} />
        <div className="min-w-0 flex-1" />
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={maximized ? "还原浏览器" : "最大化浏览器"}
          title={maximized ? "还原浏览器" : "最大化浏览器（隐藏聊天区）"}
          data-testid="browser-maximize-toggle"
          onClick={() => setMaximized(!maximized)}
          className="max-desktop:hidden"
        >
          <Icon as={maximized ? Minimize2 : Maximize2} />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="收起侧栏"
          title="收起侧栏"
          onClick={onClose}
          className="max-desktop:hidden"
        >
          <Icon as={PanelRightClose} />
        </Button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col" data-testid="browser-panel-body">
        {environmentError ? (
          <div className="p-4 text-[12px] text-destructive" role="alert">
            {environmentError}
          </div>
        ) : !environmentId ? (
          <div className="p-4 text-[12px] text-muted-foreground">正在连接环境…</div>
        ) : (
          <>
            <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-3 py-2">
              <div className="flex min-w-0 flex-1 items-center gap-1">
                {sessions.length > 0 ? (
                  <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                    {sessions.map((session) => {
                      const active = session.tabId === activeTabId;
                      const title =
                        session.navStatus._tag === "Idle"
                          ? "新标签页"
                          : session.navStatus.title || session.navStatus.url || "浏览器";
                      return (
                        <button
                          key={session.tabId}
                          type="button"
                          data-testid={`browser-tab-${session.tabId}`}
                          onClick={() => {
                            setFrame(null);
                            setViewer(null);
                            setActiveTabId(session.tabId);
                            storeTabId(session.tabId);
                          }}
                          title={title}
                          className={cn(
                            "max-w-40 shrink-0 truncate rounded-[var(--control-radius)] border border-transparent px-2 py-1 text-[11px] text-muted-foreground hover:bg-hover hover:text-foreground",
                            active && "border-border bg-selected font-medium text-foreground",
                          )}
                        >
                          {title}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <span className="text-[11px] text-muted-foreground">
                    还没有打开的浏览器标签页
                  </span>
                )}
                {sessions.length > 0 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="打开新标签页"
                    title="打开新标签页"
                    loading={creatingTab}
                    onClick={() => void createBlankTab()}
                  >
                    +
                  </Button>
                )}
              </div>
              <span
                data-testid="browser-connection-state"
                className={cn(
                  "inline-flex shrink-0 items-center gap-1 text-[10px] text-muted-foreground",
                  connected ? "text-foreground" : "text-muted-foreground",
                )}
              >
                <Icon
                  as={Circle}
                  size={8}
                  className={connected ? "fill-success text-success" : ""}
                />
                {connected ? "已连接" : "重连中"}
              </span>
            </div>

            {activeTabId ? (
              <>
                <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-3 py-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="后退"
                    title={canControl ? "后退" : "接管后可后退"}
                    disabled={!canControl}
                    onClick={() => void goHistory("back")}
                    className={cn(!canControl && "opacity-40")}
                  >
                    <Icon as={ChevronLeft} />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="前进"
                    title={canControl ? "前进" : "接管后可前进"}
                    disabled={!canControl}
                    onClick={() => void goHistory("forward")}
                    className={cn(!canControl && "opacity-40")}
                  >
                    <Icon as={ChevronRight} />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="刷新页面"
                    title={canControl ? "刷新" : "接管后可刷新"}
                    disabled={!canControl}
                    onClick={() => void reload()}
                    className={cn(!canControl && "opacity-40")}
                  >
                    <Icon as={RefreshCw} />
                  </Button>
                  <form
                    className="flex min-w-0 flex-1 items-center gap-1"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void navigateTo(address);
                    }}
                  >
                    <input
                      data-testid="browser-address"
                      aria-label="地址栏"
                      value={address}
                      disabled={!canControl}
                      onFocus={(event) => {
                        setAddressDirty(true);
                        event.currentTarget.select();
                      }}
                      onBlur={() => {
                        setAddressDirty(false);
                        setAddress(activeUrl);
                      }}
                      onChange={(event) => setAddress(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          event.preventDefault();
                          setAddressDirty(false);
                          setAddress(activeUrl);
                          event.currentTarget.blur();
                        }
                      }}
                      placeholder={canControl ? "输入网址并回车" : "接管后可输入网址"}
                      className="min-h-8 min-w-0 flex-1 rounded-[var(--control-radius)] border border-border bg-background px-2.5 text-[12px] text-foreground placeholder:text-muted-foreground focus-visible:border-foreground focus-visible:outline-none disabled:bg-muted disabled:text-muted-foreground max-desktop:min-h-11"
                    />
                    {status?.loading && (
                      <Icon
                        as={RefreshCw}
                        size={12}
                        className="animate-spin text-muted-foreground"
                      />
                    )}
                  </form>
                  {canControl ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      data-testid="browser-release-control"
                      loading={busy}
                      onClick={() => void releaseControl()}
                    >
                      <Icon as={Power} size={12} />
                      交还
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="default"
                      size="xs"
                      data-testid="browser-take-control"
                      loading={busy}
                      onClick={() => void takeControl()}
                    >
                      <Icon as={MousePointer2} size={12} />
                      接管控制
                    </Button>
                  )}
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-3 py-1.5 text-[11px] text-muted-foreground">
                  <span
                    data-testid="browser-controller-badge"
                    className="inline-flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-[10px] text-foreground"
                  >
                    <span
                      className={cn(
                        "size-1.5 rounded-full",
                        controller === "you" ? "bg-success" : "bg-warning",
                      )}
                    />
                    {controllerLabel}
                  </span>
                  <select
                    aria-label="浏览器视口"
                    data-testid="browser-viewport-mode"
                    value={viewportMode}
                    disabled={!canControl}
                    onChange={(event) => {
                      const next = event.target.value as "fill" | "preset" | "freeform";
                      setViewportMode(next);
                      if (next === "fill") void runAction("resize", { mode: "fill" });
                    }}
                    className="min-h-6 rounded-[var(--control-radius)] border border-border bg-background px-1.5 text-[11px] text-foreground disabled:opacity-50 max-desktop:min-h-11"
                  >
                    <option value="fill">自适应</option>
                    <option value="preset">设备预设</option>
                    <option value="freeform">自定义</option>
                  </select>
                  {viewportMode === "preset" && (
                    <>
                      <select
                        aria-label="设备"
                        value={preset}
                        disabled={!canControl}
                        onChange={(event) =>
                          setPreset(event.target.value as BrowserViewportPresetId)
                        }
                        className="min-h-6 rounded-[var(--control-radius)] border border-border bg-background px-1.5 text-[11px] text-foreground disabled:opacity-50 max-desktop:min-h-11"
                      >
                        {VIEWPORT_PRESETS.map(([id, label]) => (
                          <option key={id} value={id}>
                            {label}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={!canControl}
                        onClick={() =>
                          setOrientation((current) =>
                            current === "portrait" ? "landscape" : "portrait",
                          )
                        }
                        className="rounded-[var(--control-radius)] border border-border bg-background px-1.5 py-0.5 text-[11px] hover:border-foreground disabled:opacity-50"
                        title="切换横竖屏"
                      >
                        {orientation === "portrait" ? "竖屏" : "横屏"}
                      </button>
                    </>
                  )}
                  {viewportMode === "freeform" && (
                    <>
                      <input
                        aria-label="视口宽度"
                        type="number"
                        min={240}
                        max={3840}
                        value={customWidth}
                        disabled={!canControl}
                        onChange={(event) => setCustomWidth(event.target.value)}
                        className="w-16 min-h-6 rounded-[var(--control-radius)] border border-border bg-background px-1.5 text-[11px] max-desktop:min-h-11"
                      />
                      <span>×</span>
                      <input
                        aria-label="视口高度"
                        type="number"
                        min={240}
                        max={3840}
                        value={customHeight}
                        disabled={!canControl}
                        onChange={(event) => setCustomHeight(event.target.value)}
                        className="w-16 min-h-6 rounded-[var(--control-radius)] border border-border bg-background px-1.5 text-[11px] max-desktop:min-h-11"
                      />
                    </>
                  )}
                  {viewportMode !== "fill" && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      disabled={!canControl}
                      onClick={() => void applyViewport()}
                    >
                      应用
                    </Button>
                  )}
                  <label className="inline-flex items-center gap-1">
                    外观
                    <select
                      aria-label="页面外观"
                      data-testid="browser-appearance"
                      value={status?.colorScheme ?? appearance}
                      disabled={!canControl}
                      onChange={(event) => {
                        const next = event.target.value as BrowserAppearancePreference;
                        setAppearance(next);
                        void runAction("setColorScheme", { colorScheme: next });
                      }}
                      className="min-h-6 rounded-[var(--control-radius)] border border-border bg-background px-1.5 text-[11px] text-foreground disabled:opacity-50 max-desktop:min-h-11"
                    >
                      {APPEARANCES.map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="ml-auto flex items-center gap-1">
                    <Button
                      type="button"
                      variant={picking ? "default" : "ghost"}
                      size="xs"
                      aria-pressed={picking}
                      data-testid="browser-pick-element"
                      disabled={!canControl || busy}
                      onClick={() => {
                        setPicking((current) => !current);
                        setPicked(null);
                      }}
                      title="点选页面元素并读取选择器"
                    >
                      <Icon as={Crosshair} size={12} />
                      选元素
                    </Button>
                    <Button
                      type="button"
                      variant={recording ? "destructive" : "ghost"}
                      size="xs"
                      data-testid="browser-recording-toggle"
                      disabled={!canControl || busy}
                      onClick={() => void startOrStopRecording()}
                      title={recording ? "停止并保存录制" : "开始录制当前标签页"}
                    >
                      <Icon as={recording ? Square : Circle} size={12} />
                      {recording
                        ? `录制中 ${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}`
                        : "录制"}
                    </Button>
                  </div>
                </div>

                {statusError && (
                  <div
                    role="alert"
                    data-testid="browser-status-error"
                    className="border-b border-border bg-muted px-3 py-1.5 text-[11px] text-muted-foreground"
                  >
                    浏览器状态暂不可用：{statusError}
                  </div>
                )}

                <div className="relative flex min-h-0 flex-1 flex-col bg-muted">
                  {activeSession?.navStatus._tag === "LoadFailed" && !frame && (
                    <div className="absolute inset-0 z-10 flex items-center justify-center p-4">
                      <div className="max-w-md rounded-[var(--radius)] border border-border bg-background p-4 text-[12px]">
                        <div className="font-medium text-foreground">页面加载失败</div>
                        <div className="mt-1 break-all text-muted-foreground">
                          {activeSession.navStatus.url}
                        </div>
                        <div className="mt-2 text-muted-foreground">
                          {activeSession.navStatus.code} {activeSession.navStatus.description}
                        </div>
                      </div>
                    </div>
                  )}
                  <div
                    ref={frameAreaRef}
                    tabIndex={0}
                    data-testid="browser-frame-area"
                    aria-label="浏览器页面"
                    className={cn(
                      "relative flex min-h-0 flex-1 items-center justify-center overflow-auto p-2 outline-none",
                      canControl ? "cursor-default" : "cursor-not-allowed",
                    )}
                    onClick={(event) =>
                      event.target === event.currentTarget && event.currentTarget.focus()
                    }
                    onMouseDown={(event) => {
                      if (event.target === event.currentTarget) return;
                    }}
                    onContextMenu={(event) => void clickFrame(event, "right")}
                    onClickCapture={(event) => {
                      if (event.target instanceof HTMLImageElement) {
                        void clickFrame(event, "left");
                      }
                    }}
                    onWheel={onWheel}
                    onKeyDown={onKeyDown}
                  >
                    {frame && frame.tabId === activeTabId ? (
                      <>
                        <img
                          src={`data:${frame.screenshot.mimeType};base64,${frame.screenshot.data}`}
                          alt={frame.title || "浏览器页面"}
                          draggable={false}
                          className={cn(
                            "block max-h-full max-w-full select-none object-contain shadow-sm",
                            picking && canControl && "cursor-crosshair",
                          )}
                          style={{
                            width: "auto",
                            height: "auto",
                            maxHeight: "100%",
                            maxWidth: "100%",
                          }}
                        />
                        {frame.loading && (
                          <div className="pointer-events-none absolute inset-x-0 top-0 h-0.5 overflow-hidden bg-muted">
                            <div className="h-full w-1/3 animate-pulse bg-primary" />
                          </div>
                        )}
                      </>
                    ) : (
                      <div className="flex max-w-sm flex-col items-center gap-2 p-6 text-center text-[12px] text-muted-foreground">
                        {activeSession ? "等待页面画面…" : "这个 Chat 还没有打开浏览器页面"}
                      </div>
                    )}
                    {picking && canControl && (
                      <div className="pointer-events-none absolute left-1/2 top-3 -translate-x-1/2 rounded-full border border-border bg-background px-3 py-1 text-[11px] text-foreground shadow">
                        在页面上点选一个元素，Esc 取消
                      </div>
                    )}
                    {!canControl && activeTabId && (
                      <div className="absolute right-3 top-3 flex items-center gap-1 rounded-[var(--radius)] border border-border bg-background/95 px-2 py-1 text-[11px] shadow">
                        <Icon as={PlugZap} size={12} />
                        {controllerLabel}
                        <Button
                          type="button"
                          variant="default"
                          size="xs"
                          onClick={() => void takeControl()}
                        >
                          接管
                        </Button>
                      </div>
                    )}
                  </div>
                </div>

                {dialog && (
                  <div
                    data-testid="browser-dialog"
                    className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border bg-background px-3 py-2 text-[12px]"
                  >
                    <span className="min-w-0 flex-1 break-words text-foreground">
                      {dialog.message || "页面弹窗"}
                    </span>
                    {dialog.type === "prompt" && (
                      <input
                        aria-label="弹窗输入"
                        value={dialogPrompt}
                        onChange={(event) => setDialogPrompt(event.target.value)}
                        className="min-h-8 w-48 rounded-[var(--control-radius)] border border-border bg-background px-2 text-[12px] max-desktop:min-h-11"
                      />
                    )}
                    {dialog.type !== "auth" && (
                      <Button
                        type="button"
                        variant="default"
                        size="xs"
                        disabled={busy}
                        onClick={() => void resolveDialog(true)}
                      >
                        确定
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      disabled={busy}
                      onClick={() => void resolveDialog(false)}
                    >
                      {dialog.type === "auth" ? "关闭登录框" : "取消"}
                    </Button>
                  </div>
                )}

                {fileChooser && (
                  <div
                    data-testid="browser-file-chooser"
                    className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border bg-background px-3 py-2 text-[12px]"
                  >
                    <Icon as={Upload} size={13} />
                    <span className="text-foreground">页面请求选择文件</span>
                    <label className="ml-auto inline-flex cursor-pointer items-center gap-1 rounded-control border border-border bg-background px-2 py-1 text-[11px] hover:border-foreground">
                      选择文件
                      <input
                        type="file"
                        data-testid="browser-file-input"
                        multiple={fileChooser.multiple}
                        accept={fileChooser.accept || undefined}
                        disabled={busy}
                        className="sr-only"
                        onChange={(event) => void onFileChosen(event)}
                      />
                    </label>
                  </div>
                )}

                {actionError && (
                  <div
                    role="alert"
                    data-testid="browser-action-error"
                    className="flex shrink-0 items-center gap-2 border-t border-destructive bg-destructive-soft px-3 py-1.5 text-[11px] text-destructive"
                  >
                    <span className="min-w-0 flex-1">{actionError}</span>
                    <button
                      type="button"
                      onClick={() => setActionError(null)}
                      className="underline"
                    >
                      关闭
                    </button>
                  </div>
                )}

                {(notice || picked) && (
                  <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border bg-background px-3 py-1.5 text-[11px] text-muted-foreground">
                    {picked && (
                      <>
                        <span className="font-mono text-foreground">
                          {picked.tag}
                          {picked.selector ? ` ${picked.selector}` : ""}
                        </span>
                        {picked.text && (
                          <span className="min-w-0 flex-1 truncate">{picked.text}</span>
                        )}
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 underline"
                          onClick={() => {
                            void navigator.clipboard?.writeText(
                              picked.selector || picked.text || picked.tag,
                            );
                            setNotice("元素选择器已复制");
                          }}
                        >
                          <Icon as={Copy} size={11} />
                          复制
                        </button>
                      </>
                    )}
                    {notice && (
                      <>
                        <span className="min-w-0 flex-1 break-all text-foreground">{notice}</span>
                        <button type="button" onClick={() => setNotice(null)} className="underline">
                          关闭
                        </button>
                      </>
                    )}
                  </div>
                )}
              </>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                <Icon as={Monitor} size={28} className="text-muted-foreground" />
                <div className="text-[12px] font-medium text-foreground">
                  Agent 还没有打开浏览器页面
                </div>
                <div className="max-w-xs text-[11px] text-muted-foreground">
                  浏览器页面属于当前 Chat 的运行环境。Agent 调用 browser_open
                  后，这里会出现实时画面。
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-testid="browser-open-tab"
                  loading={creatingTab}
                  onClick={() => void createBlankTab()}
                >
                  打开新标签页
                </Button>
                {status?.downloads && status.downloads.length > 0 && (
                  <div className="mt-2 text-left text-[11px] text-muted-foreground">
                    <div className="flex items-center gap-1">
                      <Icon as={Download} size={12} /> 最近下载
                    </div>
                    {status.downloads.slice(-3).map((download) => (
                      <div
                        key={`${download.completedAt}:${download.fileName}`}
                        className="break-all"
                      >
                        {download.fileName}（{formatBytes(download.sizeBytes)}）
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
