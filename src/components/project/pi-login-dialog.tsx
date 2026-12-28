import { useEffect, useRef, useState } from "react";
import { Check, Copy, ExternalLink, LoaderCircle } from "lucide-react";
import type { AppError } from "../../contracts/result";
import type {
  PiAuthType,
  PiLoginEvent,
  PiLoginPrompt,
  PiLoginSnapshot,
  PiProvider,
} from "../../contracts/project-pi";
import {
  answerProjectPiLoginPromptFn,
  cancelProjectPiLoginFn,
  getProjectPiLoginFn,
  startProjectPiLoginFn,
} from "../../server/functions/project-pi";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "../ui/dialog";
import { Field } from "../ui/field";
import { Icon } from "../ui/icon";
import { Input } from "../ui/input";
import { ResultError } from "./result-error";

const POLL_INTERVAL_MS = 900;

function requestFailure(): AppError {
  return { code: "internal", message: "请求失败，请稍后重试。", requestId: "client" };
}

function CopyButton({ value, label = "复制" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setFailed(false);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setFailed(true);
    }
  }

  return (
    <span className="inline-flex items-center gap-1.5">
      <Button type="button" variant="secondary" size="xs" onClick={() => void copy()}>
        <Icon as={copied ? Check : Copy} size={12} />
        {copied ? "已复制" : label}
      </Button>
      {failed && <span className="text-[11px] text-destructive">复制失败，请手动复制</span>}
    </span>
  );
}

function EventNotice({ event }: { event: PiLoginEvent }) {
  if (event.type === "info") {
    return (
      <div
        data-testid="pi-login-event-info"
        className="rounded-container border border-border bg-background px-3 py-2.5 text-xs leading-6"
      >
        <p className="whitespace-pre-wrap break-words">{event.message}</p>
        {event.links && event.links.length > 0 && (
          <ul className="mt-2 flex flex-col gap-1.5">
            {event.links.map((link) => (
              <li key={link.url} className="flex min-w-0 flex-wrap items-center gap-2">
                <a
                  href={link.url}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="min-w-0 break-all underline underline-offset-3"
                >
                  {link.label || link.url}
                </a>
                <CopyButton value={link.url} />
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }
  if (event.type === "auth_url") {
    return (
      <div
        data-testid="pi-login-event-auth-url"
        className="rounded-container border border-border bg-background px-3 py-2.5 text-xs leading-6"
      >
        <p>
          在浏览器中完成 Provider
          登录，然后回到这个对话框；如果回调没有自动完成，请粘贴授权码或完整回调地址。
        </p>
        {event.instructions && (
          <p className="mt-1 whitespace-pre-wrap text-muted-foreground">{event.instructions}</p>
        )}
        <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2">
          <a
            href={event.url}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex min-w-0 items-center gap-1 break-all underline underline-offset-3"
            data-testid="pi-login-auth-link"
          >
            <Icon as={ExternalLink} size={12} />
            <span className="break-all">{event.url}</span>
          </a>
          <CopyButton value={event.url} label="复制链接" />
        </div>
      </div>
    );
  }
  if (event.type === "device_code") {
    return (
      <div
        data-testid="pi-login-event-device-code"
        className="rounded-container border border-border bg-background px-3 py-2.5 text-xs leading-6"
      >
        <p>在浏览器中打开验证页面，并输入下面的设备码：</p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <code
            data-testid="pi-login-device-code"
            className="rounded-sm bg-code-background px-2 py-1 font-mono text-sm tracking-wider break-all"
          >
            {event.userCode}
          </code>
          <CopyButton value={event.userCode} label="复制设备码" />
        </div>
        <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2">
          <a
            href={event.verificationUri}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex min-w-0 items-center gap-1 break-all underline underline-offset-3"
          >
            <Icon as={ExternalLink} size={12} />
            <span className="break-all">{event.verificationUri}</span>
          </a>
          <CopyButton value={event.verificationUri} label="复制验证地址" />
        </div>
        {(event.expiresInSeconds || event.intervalSeconds) && (
          <p className="mt-1 text-muted-foreground">
            {event.expiresInSeconds
              ? `有效期约 ${Math.ceil(event.expiresInSeconds / 60)} 分钟`
              : ""}
            {event.expiresInSeconds && event.intervalSeconds ? " · " : ""}
            {event.intervalSeconds ? `轮询间隔 ${event.intervalSeconds} 秒` : ""}
          </p>
        )}
      </div>
    );
  }
  return (
    <div
      data-testid="pi-login-event-progress"
      className="flex items-center gap-2 text-xs text-muted-foreground"
    >
      <Icon as={LoaderCircle} size={13} className="animate-spin" />
      <span className="break-words">{event.message}</span>
    </div>
  );
}

function PromptForm({
  prompt,
  disabled,
  onSubmit,
}: {
  prompt: PiLoginPrompt;
  disabled: boolean;
  onSubmit: (value: string) => Promise<void>;
}) {
  const [value, setValue] = useState(() =>
    prompt.type === "select" && prompt.default ? prompt.default : "",
  );
  const [submitting, setSubmitting] = useState(false);

  async function submit(answer: string) {
    if (disabled || submitting) return;
    setSubmitting(true);
    try {
      await onSubmit(answer);
    } finally {
      setSubmitting(false);
    }
  }

  if (prompt.type === "select") {
    return (
      <div data-testid="pi-login-prompt-select" className="flex flex-col gap-2">
        <p className="text-xs leading-6">{prompt.message}</p>
        <div className="flex flex-col gap-2">
          {prompt.options.map((option) => (
            <button
              key={option.id}
              type="button"
              disabled={disabled || submitting}
              onClick={() => void submit(option.id)}
              data-testid={`pi-login-select-option-${option.id}`}
              className="rounded-container border border-border bg-background px-3 py-2 text-left text-xs leading-5 hover:border-foreground disabled:opacity-50"
            >
              <span className="font-medium">{option.label}</span>
              {option.description && (
                <span className="mt-0.5 block text-muted-foreground">{option.description}</span>
              )}
            </button>
          ))}
        </div>
      </div>
    );
  }

  const isManual = prompt.type === "manual_code";
  return (
    <form
      className="flex flex-col gap-2"
      data-testid={`pi-login-prompt-${prompt.type}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (value.trim()) void submit(value);
      }}
    >
      <Field
        label={prompt.message}
        hint={isManual ? "粘贴授权页面显示的授权码，或浏览器最终跳转到的完整回调 URL。" : undefined}
      >
        <Input
          type={prompt.type === "secret" ? "password" : "text"}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder={prompt.placeholder ?? (prompt.type === "secret" ? "输入密钥" : "输入内容")}
          autoComplete="off"
          autoFocus
          spellCheck={false}
          disabled={disabled || submitting}
          data-testid={
            prompt.type === "secret"
              ? "pi-login-secret-input"
              : isManual
                ? "pi-login-manual-code-input"
                : "pi-login-text-input"
          }
        />
      </Field>
      <div className="flex justify-end">
        <Button
          type="submit"
          size="sm"
          loading={submitting}
          disabled={disabled || !value.trim()}
          data-testid="pi-login-prompt-submit"
        >
          {isManual ? "提交授权码" : "继续"}
        </Button>
      </div>
    </form>
  );
}

export function PiLoginDialog({
  projectId,
  provider,
  authType,
  open,
  onOpenChange,
  onCompleted,
}: {
  projectId: string;
  provider: PiProvider;
  authType: PiAuthType;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCompleted: () => void;
}) {
  const [snapshot, setSnapshot] = useState<PiLoginSnapshot | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [starting, setStarting] = useState(false);
  const [answering, setAnswering] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const startedRef = useRef(false);
  const closedRef = useRef(false);
  const loginIdRef = useRef<string | null>(null);
  const statusRef = useRef<PiLoginSnapshot["status"] | null>(null);
  const completedNotifiedRef = useRef(false);

  useEffect(() => {
    statusRef.current = snapshot?.status ?? null;
    if (snapshot?.status === "completed" && !completedNotifiedRef.current) {
      completedNotifiedRef.current = true;
      onCompleted();
    }
  }, [snapshot?.status, onCompleted]);

  useEffect(() => {
    closedRef.current = false;
    if (!open || startedRef.current) return;
    startedRef.current = true;
    let cancelled = false;
    setStarting(true);
    setError(null);
    void (async () => {
      try {
        const result = await startProjectPiLoginFn({
          data: { projectId, providerId: provider.id, authType },
        });
        if (cancelled) {
          if (result.ok)
            void cancelProjectPiLoginFn({ data: { projectId, loginId: result.data.loginId } });
          return;
        }
        if (!result.ok) {
          setError(result.error);
          return;
        }
        loginIdRef.current = result.data.loginId;
        setSnapshot(result.data);
      } catch {
        if (!cancelled) setError(requestFailure());
      } finally {
        if (!cancelled) setStarting(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, projectId, provider.id, authType]);

  useEffect(() => {
    if (!open) {
      startedRef.current = false;
      loginIdRef.current = null;
      completedNotifiedRef.current = false;
      setSnapshot(null);
      setError(null);
      setStarting(false);
      setAnswering(false);
      setCancelling(false);
      return;
    }
  }, [open]);

  useEffect(() => {
    if (!open || !snapshot) return;
    if (snapshot.status !== "starting" && snapshot.status !== "pending") return;
    const loginId = snapshot.loginId;
    let stopped = false;
    let timer: number | undefined;
    const poll = async () => {
      if (stopped) return;
      try {
        const result = await getProjectPiLoginFn({ data: { projectId, loginId } });
        if (stopped) return;
        if (result.ok) {
          setSnapshot(result.data);
        } else {
          setError(result.error);
          stopped = true;
          return;
        }
      } catch {
        if (!stopped) {
          setError(requestFailure());
          stopped = true;
          return;
        }
      }
      if (!stopped) timer = window.setTimeout(() => void poll(), POLL_INTERVAL_MS);
    };
    timer = window.setTimeout(() => void poll(), POLL_INTERVAL_MS);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [open, projectId, snapshot?.loginId, snapshot?.status]);

  async function answer(value: string) {
    const current = snapshot;
    if (!current?.prompt) return;
    setAnswering(true);
    setError(null);
    try {
      const result = await answerProjectPiLoginPromptFn({
        data: {
          projectId,
          loginId: current.loginId,
          promptId: current.prompt.id,
          answer: value,
        },
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setSnapshot(result.data);
    } catch {
      setError(requestFailure());
    } finally {
      setAnswering(false);
    }
  }

  async function cancelLogin() {
    const loginId = loginIdRef.current ?? snapshot?.loginId;
    if (!loginId) return;
    setCancelling(true);
    setError(null);
    try {
      const result = await cancelProjectPiLoginFn({ data: { projectId, loginId } });
      if (result.ok) setSnapshot(result.data);
      else setError(result.error);
    } catch {
      setError(requestFailure());
    } finally {
      setCancelling(false);
    }
  }

  async function dismiss() {
    if (closedRef.current) return;
    closedRef.current = true;
    const loginId = loginIdRef.current ?? snapshot?.loginId;
    const status = statusRef.current;
    if (loginId && (status === "starting" || status === "pending")) {
      void cancelProjectPiLoginFn({ data: { projectId, loginId } }).catch(() => undefined);
    }
    onOpenChange(false);
  }

  const status = snapshot?.status;
  const pending = starting || status === "starting" || status === "pending";
  const prompt = snapshot?.prompt ?? null;
  const recentEvents = snapshot?.events ?? [];
  const canCancel = Boolean(loginIdRef.current ?? snapshot?.loginId) && status !== "cancelled";

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) void dismiss();
        else onOpenChange(true);
      }}
    >
      <DialogContent className="w-[520px]" data-testid="pi-login-dialog" showCloseButton={false}>
        <DialogTitle>
          登录 {provider.name} ·{" "}
          {authType === "oauth" ? (provider.oauthLabel ?? "OAuth") : "API Key"}
        </DialogTitle>
        <DialogDescription>
          登录凭据只会写入当前 Project 的 Pi profile，不会写入宿主账号或返回浏览器明文。
        </DialogDescription>

        {starting && (
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <Icon as={LoaderCircle} size={14} className="animate-spin" />
            正在准备登录流程…
          </p>
        )}

        {snapshot?.redirectUri && (
          <div
            data-testid="pi-login-redirect-uri"
            className="rounded-container border border-border bg-background px-3 py-2 text-xs leading-6"
          >
            <p className="text-muted-foreground">浏览器回调地址</p>
            <div className="mt-1 flex min-w-0 flex-wrap items-center gap-2">
              <code className="min-w-0 font-mono text-[11px] break-all">
                {snapshot.redirectUri}
              </code>
              <CopyButton value={snapshot.redirectUri} />
            </div>
          </div>
        )}

        {recentEvents.length > 0 && (
          <div
            className="flex max-h-72 flex-col gap-2 overflow-y-auto pr-0.5"
            data-testid="pi-login-events"
          >
            {recentEvents.map((event, index) => (
              <EventNotice key={`${snapshot?.loginId}-${index}-${event.type}`} event={event} />
            ))}
          </div>
        )}

        {pending && !prompt && !starting && (
          <p
            data-testid="pi-login-pending"
            className="flex items-center gap-2 text-xs text-muted-foreground"
          >
            <Icon as={LoaderCircle} size={14} className="animate-spin" />
            等待 Provider 授权或浏览器回调…
          </p>
        )}

        {prompt && pending && (
          <div className="rounded-container border border-border bg-muted/30 p-3">
            <PromptForm key={prompt.id} prompt={prompt} disabled={answering} onSubmit={answer} />
          </div>
        )}

        {status === "completed" && (
          <div
            role="status"
            data-testid="pi-login-completed"
            className="flex items-start gap-2 rounded-container border border-status-success/40 bg-status-success/5 px-3 py-2.5 text-xs leading-6"
          >
            <Icon as={Check} size={15} className="mt-1 shrink-0 text-status-success" />
            <div className="min-w-0">
              <p>登录完成，凭据已保存。</p>
              {snapshot?.credential && (
                <p className="mt-0.5 text-muted-foreground">
                  {snapshot.credential.account
                    ? `${snapshot.credential.account} · ${snapshot.credential.masked}`
                    : snapshot.credential.masked}
                </p>
              )}
            </div>
          </div>
        )}

        {status === "failed" && (
          <ResultError
            error={{
              code: "validation_failed",
              message: snapshot?.error || "登录未完成，请重新发起。",
              requestId: "login",
            }}
            testId="pi-login-failed"
          />
        )}

        {status === "cancelled" && (
          <p data-testid="pi-login-cancelled" className="text-xs leading-6 text-muted-foreground">
            登录已取消，未保存新的凭据。
          </p>
        )}

        {error && <ResultError error={error} testId="pi-login-error" />}

        <DialogFooter>
          {pending && (
            <Button
              type="button"
              variant="secondary"
              loading={cancelling}
              disabled={!canCancel || cancelling}
              onClick={() => void cancelLogin()}
              data-testid="pi-login-cancel"
            >
              取消登录
            </Button>
          )}
          {(status === "completed" || status === "failed" || status === "cancelled") && (
            <Button
              type="button"
              variant="secondary"
              onClick={onChangedClose}
              data-testid="pi-login-close"
            >
              关闭
            </Button>
          )}
          {!snapshot && !starting && (error || status === undefined) && (
            <Button
              type="button"
              variant="secondary"
              onClick={() => void dismiss()}
              data-testid="pi-login-close"
            >
              关闭
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );

  function onChangedClose() {
    closedRef.current = true;
    onOpenChange(false);
  }
}
