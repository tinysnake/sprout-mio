import * as NodeUtil from "node:util";
import {
  BROWSER_AUTOMATION_ERROR_TAGS,
  type BrowserAutomationErrorTag,
} from "../contracts/browser-automation.ts";

export class BrowserHostOperationError extends Error {
  readonly tag: BrowserAutomationErrorTag;
  readonly detail: unknown;
  readonly reason: string | undefined;
  override readonly cause: unknown;
  constructor(options: {
    readonly tag: BrowserAutomationErrorTag;
    readonly message: string;
    readonly detail?: unknown;
    readonly reason?: string;
    readonly cause?: unknown;
  }) {
    super(options.message);
    this.name = "BrowserHostOperationError";
    this.tag = options.tag;
    this.detail = options.detail;
    this.reason = options.reason;
    this.cause = options.cause;
  }
}

export const isBrowserHostOperationError = (cause: unknown): cause is BrowserHostOperationError =>
  cause instanceof BrowserHostOperationError;

export class BrowserHostControlInterrupted extends Error {
  readonly reason:
    | "agentMismatch"
    | "unclaimedTab"
    | "humanControl"
    | "tabRequired"
    | "closed"
    | "interrupted"
    | "dialogPending"
    | "tabLimit";
  constructor(reason: BrowserHostControlInterrupted["reason"], message?: string) {
    super(message ?? `Browser control interrupted: ${reason}`);
    this.name = "BrowserHostControlInterrupted";
    this.reason = reason;
  }
}

const KNOWN_ACTIONABILITY = [
  /^element is (?:not (?:visible|enabled|stable|editable)|outside of the viewport)$/,
  / intercepts pointer events$/,
];

function withActionabilityReason(message: string, cause: Error): string {
  const lines = NodeUtil.stripVTControlCharacters(cause.message).split("\n");
  for (const entry of lines.reverse()) {
    const line = entry.trim().replace(/^(?:-|\d+ ×) /, "");
    if (line.endsWith(" intercepts pointer events")) {
      return `${message} Playwright last saw: another element intercepts pointer events.`;
    }
    if (KNOWN_ACTIONABILITY[0]!.test(line)) {
      return `${message} Playwright last saw: ${line}.`;
    }
    if (
      line === "waiting for scheduled navigations to finish" ||
      line === "element was detached from the DOM, retrying"
    ) {
      return `${message} Playwright last saw: ${line}.`;
    }
    if (line.startsWith("locator resolved to ")) break;
    if (line.startsWith("waiting for locator(")) {
      return `${message} Playwright was waiting for the locator to match.`;
    }
  }
  return message;
}

export function toHostOperationError(
  cause: unknown,
  context: {
    readonly operation: string;
    readonly timeoutMs?: number;
    readonly selectorKind?: "locator" | "selector";
    readonly selectorLength?: number;
  },
): BrowserHostOperationError {
  if (isBrowserHostOperationError(cause)) return cause;
  if (cause instanceof BrowserHostControlInterrupted) {
    return new BrowserHostOperationError({
      tag: "BrowserAutomationControlInterruptedError",
      message: cause.message,
      detail: { reason: cause.reason },
      cause,
    });
  }
  const message = cause instanceof Error ? cause.message : String(cause);
  const firstLine = message.split("\n")[0] ?? message;
  if (cause instanceof Error && cause.name === "TimeoutError") {
    return new BrowserHostOperationError({
      tag: "BrowserAutomationTimeoutError",
      message: withActionabilityReason(firstLine, cause),
      detail: {
        ...(context.timeoutMs === undefined ? {} : { timeoutMs: context.timeoutMs }),
        reason: withActionabilityReason(firstLine, cause),
      },
      cause,
    });
  }
  if (
    /while parsing selector|Unknown engine|Unexpected token|locator.*strict mode violation/i.test(
      message,
    )
  ) {
    return new BrowserHostOperationError({
      tag: "BrowserAutomationInvalidSelectorError",
      message: firstLine,
      detail: {
        ...(context.selectorKind === undefined ? {} : { selectorKind: context.selectorKind }),
        ...(context.selectorLength === undefined ? {} : { selectorLength: context.selectorLength }),
      },
      cause,
    });
  }
  if (/not an <input>|not editable|not an editable|element is not an <input>/i.test(message)) {
    return new BrowserHostOperationError({
      tag: "BrowserAutomationTargetNotEditableError",
      message: firstLine,
      detail: {
        ...(context.selectorKind === undefined ? {} : { selectorKind: context.selectorKind }),
        ...(context.selectorLength === undefined ? {} : { selectorLength: context.selectorLength }),
      },
      cause,
    });
  }
  return new BrowserHostOperationError({
    tag: "BrowserAutomationExecutionError",
    message: firstLine,
    reason: firstLine,
    cause,
  });
}

export function isBrowserAutomationErrorTag(value: string): value is BrowserAutomationErrorTag {
  return (BROWSER_AUTOMATION_ERROR_TAGS as readonly string[]).includes(value);
}
