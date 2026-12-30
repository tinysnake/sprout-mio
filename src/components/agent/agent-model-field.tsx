import { Autocomplete } from "@base-ui/react/autocomplete";
import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import type { AgentModelOption, AgentModelTestOutcome } from "../../contracts/agent-model";
import type { AppResult } from "../../contracts/result";
import { cn } from "cn";
import { Button } from "../ui/button";
import { Field, useFieldControl } from "../ui/field";
import { filterAgentModels, highlightModelSegments } from "./agent-model-match";
import type { MatchedAgentModel } from "./agent-model-match";

export type AgentModelCatalogView =
  | { status: "ready"; models: AgentModelOption[] }
  | { status: "loading" }
  | { status: "error" }
  | { status: "unavailable" };

type TestPhase = "idle" | "starting" | "running" | "success" | "failure";

const TEST_RUNNING_DELAY_MS = 180;
const TEST_AUTO_DISMISS_MS = 5000;

const TEST_MESSAGES: Record<Exclude<TestPhase, "idle">, string> = {
  starting: "正在启动测试…",
  running: "正在测试模型…",
  success: "模型可用",
  failure: "模型测试失败，请重试",
};

export function AgentModelField({
  idPrefix,
  label,
  value,
  initial,
  placeholder,
  hint,
  disabled,
  error,
  catalog,
  onInputChange,
  onCommit,
  onSelect,
  onClear,
  onRestore,
  onRetryModels,
  testModel,
}: {
  idPrefix: string;
  label: string;
  value: string;
  initial: string;
  placeholder: string;
  hint: string;
  disabled: boolean;
  error?: string;
  catalog: AgentModelCatalogView;
  onInputChange: (value: string) => void;
  onCommit: (value: string) => void;
  onSelect: (value: string) => void;
  onClear: () => void;
  onRestore: () => void;
  onRetryModels: () => void;
  testModel: (model: string) => Promise<AppResult<AgentModelTestOutcome>>;
}) {
  const listboxId = `${idPrefix}-listbox`;
  const hintId = `${idPrefix}-hint`;
  const field = useFieldControl();
  const inputRef = useRef<HTMLInputElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const quietFocusRef = useRef(false);
  const highlightedRef = useRef<string | null>(null);
  const testingRef = useRef(false);
  const requestTokenRef = useRef(0);
  const runningTimerRef = useRef<number | null>(null);
  const dismissTimerRef = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [filterActive, setFilterActive] = useState(false);
  const [phase, setPhase] = useState<TestPhase>("idle");

  const visible = useMemo(
    () =>
      catalog.status === "ready"
        ? filterAgentModels(catalog.models, filterActive ? value : "")
        : [],
    [catalog, filterActive, value],
  );
  const busy = phase === "starting" || phase === "running";
  const clearRunningTimer = () => {
    if (runningTimerRef.current !== null) {
      window.clearTimeout(runningTimerRef.current);
      runningTimerRef.current = null;
    }
  };
  const clearDismissTimer = () => {
    if (dismissTimerRef.current !== null) {
      window.clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
  };

  useEffect(() => {
    // 输入或模型值一变就取消进行中的测试并收起旧结果，避免结果落到新模型上。
    requestTokenRef.current += 1;
    testingRef.current = false;
    if (runningTimerRef.current !== null) {
      window.clearTimeout(runningTimerRef.current);
      runningTimerRef.current = null;
    }
    if (dismissTimerRef.current !== null) {
      window.clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
    setPhase("idle");
  }, [value]);

  useEffect(
    () => () => {
      requestTokenRef.current += 1;
      testingRef.current = false;
      if (runningTimerRef.current !== null) window.clearTimeout(runningTimerRef.current);
      if (dismissTimerRef.current !== null) window.clearTimeout(dismissTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  function focusInputQuietly() {
    quietFocusRef.current = true;
    inputRef.current?.focus({ preventScroll: true });
    quietFocusRef.current = false;
  }

  function preventMouseDown(event: MouseEvent<HTMLElement>) {
    event.preventDefault();
  }

  function handleOpenChange(nextOpen: boolean, details: { reason: string }) {
    if (nextOpen) {
      setOpen(true);
      if (details.reason !== "input-change") setFilterActive(false);
      return;
    }
    setOpen(false);
    highlightedRef.current = null;
    if (details.reason === "outside-press" || details.reason === "focus-out") {
      onCommit(value);
    }
  }

  function handleInputValueChange(nextValue: string, details: { reason: string }) {
    if (details.reason === "item-press") {
      setOpen(false);
      onSelect(nextValue);
      focusInputQuietly();
      return;
    }
    if (disabled) return;
    setFilterActive(true);
    setOpen(true);
    onInputChange(nextValue);
  }

  function handleInputFocus() {
    if (quietFocusRef.current || disabled) return;
    setOpen(true);
    setFilterActive(false);
  }

  function handleInputBlur() {
    if (disabled) return;
    onCommit(value);
  }

  function handleRowKeyDownCapture(event: KeyboardEvent<HTMLDivElement>) {
    if (event.target !== inputRef.current) return;
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    if (open && highlightedRef.current !== null) return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    onCommit(value);
  }

  function handleClear() {
    setFilterActive(false);
    onClear();
    focusInputQuietly();
  }

  function handleRestore() {
    setOpen(false);
    onRestore();
    focusInputQuietly();
  }

  function handleRetry() {
    onRetryModels();
    focusInputQuietly();
  }

  async function handleTest() {
    const model = value.trim();
    if (disabled || testingRef.current || model === "") return;
    testingRef.current = true;
    setOpen(false);
    clearDismissTimer();
    clearRunningTimer();
    const token = ++requestTokenRef.current;
    setPhase("starting");
    runningTimerRef.current = window.setTimeout(() => {
      runningTimerRef.current = null;
      if (requestTokenRef.current !== token) return;
      setPhase("running");
    }, TEST_RUNNING_DELAY_MS);
    const finish = (available: boolean) => {
      if (requestTokenRef.current !== token) return;
      clearRunningTimer();
      testingRef.current = false;
      setPhase(available ? "success" : "failure");
      dismissTimerRef.current = window.setTimeout(() => {
        dismissTimerRef.current = null;
        if (requestTokenRef.current !== token) return;
        setPhase("idle");
      }, TEST_AUTO_DISMISS_MS);
    };
    try {
      const result = await testModel(model);
      finish(result.ok && result.data.available);
    } catch {
      finish(false);
    }
  }

  const describedBy = [field?.describedBy, hintId].filter(Boolean).join(" ") || undefined;
  const popupNote =
    catalog.status === "loading"
      ? "正在加载模型列表…"
      : catalog.status === "error"
        ? "模型列表加载失败"
        : catalog.status === "unavailable"
          ? "从 Project 成员页进入后可加载模型列表，也可直接输入"
          : "没有匹配的模型";

  return (
    <Field label={label} htmlFor={idPrefix} error={error}>
      <div className="flex min-w-0 flex-col">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
          <div
            ref={anchorRef}
            className={cn(
              "flex min-h-9.5 min-w-0 items-center rounded-control border border-input bg-background",
              "focus-within:border-ring focus-within:shadow-[0_0_0_1px_var(--ring)]",
              open && "border-ring shadow-[0_0_0_1px_var(--ring)]",
              field?.invalid && "border-destructive",
              disabled && "bg-muted opacity-65",
              "max-desktop:min-h-11",
            )}
            onKeyDownCapture={handleRowKeyDownCapture}
          >
            <Autocomplete.Root
              items={visible}
              mode="none"
              filter={null}
              value={value}
              onValueChange={handleInputValueChange}
              itemToStringValue={(item) => item.value}
              open={open}
              onOpenChange={handleOpenChange}
              openOnInputClick
              onItemHighlighted={(item) => {
                highlightedRef.current = item?.value ?? null;
              }}
            >
              <Autocomplete.Input
                ref={inputRef}
                id={idPrefix}
                data-testid={idPrefix}
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={open}
                aria-controls={
                  open && catalog.status === "ready" && visible.length > 0 ? listboxId : undefined
                }
                aria-invalid={field?.invalid || undefined}
                aria-describedby={describedBy}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                placeholder={placeholder}
                title={value}
                value={value}
                disabled={disabled}
                className="min-w-0 flex-1 self-stretch border-0 bg-transparent px-2 py-[5px] font-mono text-xs text-foreground outline-none placeholder:font-sans placeholder:text-muted-foreground disabled:cursor-not-allowed"
                onFocus={handleInputFocus}
                onBlur={handleInputBlur}
              />
              {value !== "" && (
                <button
                  type="button"
                  data-testid={`${idPrefix}-clear`}
                  aria-label="清空模型"
                  title="清空模型"
                  disabled={disabled}
                  className="flex w-9 flex-none items-center justify-center self-stretch rounded-e-[5px] border-0 bg-transparent p-0 text-[19px] leading-none text-foreground hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-[-3px] focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-45"
                  onMouseDown={preventMouseDown}
                  onClick={handleClear}
                >
                  ×
                </button>
              )}
              <Autocomplete.Portal>
                <Autocomplete.Positioner
                  anchor={anchorRef}
                  side="bottom"
                  align="start"
                  sideOffset={4}
                  className="z-50"
                >
                  <Autocomplete.Popup
                    data-testid={`${idPrefix}-popup`}
                    aria-busy={catalog.status === "loading" || undefined}
                    className="max-h-[154px] w-[var(--anchor-width)] max-w-[var(--available-width)] overflow-auto overscroll-contain rounded-control border border-border bg-popover text-popover-foreground shadow-lg outline-hidden [scrollbar-color:var(--input)_transparent] [scrollbar-width:thin]"
                  >
                    {catalog.status !== "ready" || visible.length === 0 ? (
                      <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs text-muted-foreground">
                        <span role="status">{popupNote}</span>
                        {catalog.status === "error" && (
                          <Button
                            type="button"
                            variant="link"
                            size="sm"
                            data-testid={`${idPrefix}-retry`}
                            disabled={disabled}
                            className="text-xs"
                            onMouseDown={preventMouseDown}
                            onClick={handleRetry}
                          >
                            重试
                          </Button>
                        )}
                      </div>
                    ) : (
                      <Autocomplete.List
                        id={listboxId}
                        aria-label="Pi 模型"
                        className="m-0 list-none p-1"
                      >
                        {(item: MatchedAgentModel) => (
                          <Autocomplete.Item
                            key={item.value}
                            value={item}
                            data-testid={`${idPrefix}-option`}
                            data-value={item.value}
                            title={item.value}
                            aria-selected={item.value === value}
                            className="flex min-h-9 cursor-pointer items-center justify-between gap-1.5 rounded-[4px] px-2 py-1.5 outline-hidden select-none hover:bg-hover data-highlighted:bg-selected max-desktop:min-h-11"
                          >
                            <span className="min-w-0 truncate font-mono text-xs leading-5">
                              {highlightModelSegments(item.value, item.hits).map(
                                (segment, index) =>
                                  segment.marked ? (
                                    <mark
                                      key={index}
                                      className="bg-transparent font-bold text-inherit underline decoration-primary underline-offset-3"
                                    >
                                      {segment.text}
                                    </mark>
                                  ) : (
                                    <span key={index}>{segment.text}</span>
                                  ),
                              )}
                            </span>
                            {item.value === value && (
                              <span aria-hidden="true" className="flex-none text-xs">
                                ✓
                              </span>
                            )}
                          </Autocomplete.Item>
                        )}
                      </Autocomplete.List>
                    )}
                  </Autocomplete.Popup>
                </Autocomplete.Positioner>
              </Autocomplete.Portal>
            </Autocomplete.Root>
          </div>
          <Button
            type="button"
            variant="secondary"
            data-testid={`${idPrefix}-test`}
            disabled={disabled || value.trim() === "" || busy || catalog.status === "unavailable"}
            title={
              catalog.status === "unavailable" ? "从 Project 成员页进入后可测试模型" : undefined
            }
            className="self-stretch px-2.25 text-[13px]"
            onClick={() => void handleTest()}
          >
            测试模型
          </Button>
        </div>
        <div
          role="status"
          aria-atomic="true"
          data-testid={`${idPrefix}-feedback`}
          data-kind={phase}
          className={cn(
            phase !== "idle" && "mt-1.5 flex items-center gap-1.75 text-xs break-words",
            (phase === "starting" || phase === "running") && "text-status-running",
            phase === "success" && "text-status-success",
            phase === "failure" && "text-destructive",
          )}
        >
          {phase !== "idle" && (
            <>
              {phase === "running" ? (
                <span
                  aria-hidden="true"
                  className="size-3 flex-none animate-spin rounded-full border-[1.5px] border-current border-e-transparent motion-reduce:animate-none"
                />
              ) : (
                <span aria-hidden="true" className="flex-none text-sm leading-none">
                  {phase === "starting" ? "◷" : phase === "success" ? "✓" : "!"}
                </span>
              )}
              <span>{TEST_MESSAGES[phase]}</span>
            </>
          )}
        </div>
        <div className="mt-1.25 flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-xs leading-6 text-muted-foreground">
          <span id={hintId}>{hint}</span>
          {initial !== "" && value !== initial && (
            <Button
              type="button"
              variant="link"
              size="sm"
              data-testid={`${idPrefix}-restore`}
              title={`恢复原值 ${initial}`}
              aria-label={`恢复原值 ${initial}`}
              disabled={disabled}
              className="text-xs"
              onMouseDown={preventMouseDown}
              onClick={handleRestore}
            >
              恢复原值
            </Button>
          )}
        </div>
      </div>
    </Field>
  );
}
