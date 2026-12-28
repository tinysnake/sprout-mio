import { Select } from "@base-ui/react/select";
import { useId } from "react";
import type { ThinkingLevel } from "../../contracts/agent-model";
import { cn } from "cn";
import { Field, useFieldControl } from "../ui/field";

const DEFAULT_VALUE = "__default__";

export function AgentEffortField({
  idPrefix,
  label,
  displayedValue,
  emptyLabel = "使用默认",
  options,
  hint,
  invalid,
  disabled,
  error,
  onValueChange,
}: {
  idPrefix: string;
  label: string;
  displayedValue: string;
  emptyLabel?: string;
  options: readonly ThinkingLevel[] | undefined;
  hint: string | undefined;
  invalid: boolean;
  disabled: boolean;
  error?: string;
  onValueChange: (value: string) => void;
}) {
  const field = useFieldControl();
  const hintId = useId() + "effort-hint";
  const choices = [
    { value: "", label: emptyLabel },
    ...(options ?? []).map((level) => ({ value: level as string, label: level })),
  ];
  const selectValue = displayedValue === "" ? DEFAULT_VALUE : displayedValue;
  const triggerDisabled = disabled || options === undefined;
  const describedBy =
    [field?.describedBy, hint ? hintId : undefined].filter(Boolean).join(" ") || undefined;

  return (
    <Field label={label} htmlFor={idPrefix} error={error}>
      <div className="flex min-w-0 flex-col">
        <Select.Root
          value={selectValue}
          modal={false}
          disabled={triggerDisabled}
          onValueChange={(next, details) => {
            // 只把用户选中选项当作草稿变化；目录变化或隐藏弹层同步时 Base UI 会程序化重置值。
            if (details.reason !== "item-press") return;
            onValueChange(next === DEFAULT_VALUE || next == null ? "" : String(next));
          }}
        >
          <Select.Trigger
            id={idPrefix}
            data-testid={idPrefix}
            title={displayedValue || emptyLabel}
            aria-describedby={describedBy}
            aria-invalid={field?.invalid || undefined}
            className={cn(
              "flex min-h-9.5 w-full min-w-0 items-center justify-between gap-2 rounded-control border border-input bg-background px-2.25 py-[5px] text-start text-[13px] text-foreground",
              "hover:enabled:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
              "data-popup-open:border-ring data-popup-open:shadow-[0_0_0_1px_var(--ring)]",
              "aria-invalid:border-destructive",
              "disabled:cursor-not-allowed disabled:bg-muted disabled:opacity-65",
              "max-desktop:min-h-11",
            )}
          >
            <span className={cn("min-w-0 truncate", displayedValue !== "" && "font-mono text-xs")}>
              {displayedValue || emptyLabel}
            </span>
            <span
              aria-hidden="true"
              className="me-[3px] h-1.75 w-1.75 flex-none -translate-y-0.5 rotate-45 border-0 border-e border-b border-solid border-current"
            />
          </Select.Trigger>
          <Select.Portal>
            <Select.Positioner
              side="bottom"
              align="start"
              sideOffset={4}
              alignItemWithTrigger={false}
              className="z-50 outline-hidden select-none"
            >
              <Select.Popup
                data-testid={`${idPrefix}-popup`}
                className="max-h-[var(--available-height)] w-[var(--anchor-width)] max-w-[var(--available-width)] overflow-auto overscroll-contain rounded-control border border-border bg-popover text-popover-foreground shadow-lg outline-hidden [scrollbar-color:var(--input)_transparent] [scrollbar-width:thin]"
              >
                <Select.List aria-label="思考强度" className="m-0 list-none p-1">
                  {choices.map((choice) => (
                    <Select.Item
                      key={choice.value === "" ? DEFAULT_VALUE : choice.value}
                      value={choice.value === "" ? DEFAULT_VALUE : choice.value}
                      data-testid={`${idPrefix}-option`}
                      data-value={choice.value}
                      className="flex min-h-8 cursor-pointer items-center justify-between gap-1.5 rounded-[4px] px-2 py-1.5 outline-hidden select-none hover:bg-hover data-highlighted:bg-selected max-desktop:min-h-11"
                    >
                      <Select.ItemText
                        className={choice.value ? "font-mono text-xs" : "text-[13px]"}
                      >
                        {choice.label}
                      </Select.ItemText>
                      <Select.ItemIndicator aria-hidden="true" className="flex-none text-xs">
                        ✓
                      </Select.ItemIndicator>
                    </Select.Item>
                  ))}
                </Select.List>
              </Select.Popup>
            </Select.Positioner>
          </Select.Portal>
        </Select.Root>
        {hint && (
          <p
            id={hintId}
            data-testid={`${idPrefix}-hint`}
            role="status"
            className={cn(
              "mt-1.25 text-xs leading-6 break-words",
              invalid ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {hint}
          </p>
        )}
      </div>
    </Field>
  );
}
