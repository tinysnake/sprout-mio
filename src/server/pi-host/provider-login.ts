import { randomBytes } from "node:crypto";
import type {
  PiAuthType,
  PiLoginEvent,
  PiLoginPrompt,
  PiLoginSnapshot,
  PiLoginStatus,
} from "../../contracts/project-pi";
import { piLoginSnapshotSchema } from "../../contracts/project-pi";
import { ProjectPiError } from "../../domain/project-pi";
import { config } from "../../lib/config";
import type { PiCredentialLike, PiRuntime, PiRuntimeProvider } from "./provider-runtime";
import {
  createProjectPiRuntime,
  sanitizeCredentialSummary,
  sanitizePublicMessage,
} from "./provider-runtime";

export const PI_AUTH_CALLBACK_PATH = "/api/pi-auth/callback";

export type PiLoginOwner = { userId: string; projectId: string };

type PromptWaiter = {
  id: string;
  prompt: PiLoginPrompt;
  resolve(value: string): void;
  reject(error: Error): void;
  cleanup(): void;
};

type RedirectWaiter = {
  uri: string;
  state: string | undefined;
  requestSignal: AbortSignal;
  resolve(url: string): void;
  reject(error: Error): void;
  cleanup(): void;
  settled: boolean;
};

type LoginSession = {
  id: string;
  userId: string;
  projectId: string;
  providerId: string;
  authType: PiAuthType;
  status: PiLoginStatus;
  events: PiLoginEvent[];
  prompt?: PromptWaiter;
  redirect?: RedirectWaiter;
  redirectUri?: string;
  error?: string;
  credential?: PiLoginSnapshot["credential"];
  controller: AbortController;
  runtime: PiRuntime;
  createdAt: number;
  updatedAt: number;
};

export type PiLoginManagerOptions = {
  createRuntime(projectId: string): Promise<PiRuntime>;
  appOrigin?: string;
  now?: () => number;
  terminalTtlMs?: number;
  activeTtlMs?: number;
  maxActivePerProject?: number;
  randomId?: (prefix: string) => string;
};

export type PiRedirectCompletion =
  | { kind: "missing"; status: number }
  | { kind: "already_handled"; status: number }
  | { kind: "state_mismatch"; status: number }
  | { kind: "invalid"; status: number; message: string }
  | { kind: "provider_error"; status: number; message: string; projectId: string }
  | { kind: "missing_code"; status: number; projectId: string }
  | { kind: "success"; status: number; projectId: string };

function randomToken(prefix: string): string {
  return `${prefix}_${randomBytes(18).toString("base64url")}`;
}

function isWebUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 4096) return undefined;
  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:" ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function safeText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\p{Cc}]+/gu, " ").trim();
  return text.length > 0 ? text.slice(0, max) : undefined;
}

type PromptPayload = PiLoginPrompt extends infer P
  ? P extends PiLoginPrompt
    ? Omit<P, "id">
    : never
  : never;

function sanitizePrompt(raw: unknown): PromptPayload | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const value = raw as Record<string, unknown>;
  const type = value.type;
  const message = sanitizePublicMessage(value.message, "");
  if (!message) return undefined;
  const placeholder = safeText(value.placeholder, 300);
  if (type === "text" || type === "secret" || type === "manual_code") {
    return {
      type,
      message,
      ...(placeholder ? { placeholder } : {}),
    };
  }
  if (type === "select") {
    if (!Array.isArray(value.options)) return undefined;
    const options = value.options.flatMap((entry) => {
      if (typeof entry !== "object" || entry === null) return [];
      const option = entry as Record<string, unknown>;
      const id = safeText(option.id, 120);
      const label = safeText(option.label, 240);
      if (!id || !label) return [];
      const description = safeText(option.description, 400);
      return [{ id, label, ...(description ? { description } : {}) }];
    });
    if (options.length === 0) return undefined;
    const fallback = typeof value.default === "string" ? value.default : undefined;
    const preferred =
      fallback && options.some((option) => option.id === fallback) ? fallback : undefined;
    return {
      type: "select",
      message,
      options,
      ...(preferred ? { default: preferred } : {}),
    };
  }
  return undefined;
}

function sanitizeEvent(raw: unknown): PiLoginEvent | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const value = raw as Record<string, unknown>;
  if (value.type === "auth_url") {
    const url = isWebUrl(value.url);
    if (!url) return undefined;
    const instructions = sanitizePublicMessage(value.instructions, "");
    return { type: "auth_url", url, ...(instructions ? { instructions } : {}) };
  }
  if (value.type === "device_code") {
    const userCode = safeText(value.userCode, 200);
    const verificationUri = isWebUrl(value.verificationUri);
    if (!userCode || !verificationUri) return undefined;
    const intervalSeconds =
      typeof value.intervalSeconds === "number" &&
      Number.isFinite(value.intervalSeconds) &&
      value.intervalSeconds >= 0
        ? value.intervalSeconds
        : undefined;
    const expiresInSeconds =
      typeof value.expiresInSeconds === "number" &&
      Number.isFinite(value.expiresInSeconds) &&
      value.expiresInSeconds >= 0
        ? value.expiresInSeconds
        : undefined;
    return {
      type: "device_code",
      userCode,
      verificationUri,
      ...(value.openBrowserOnConfirm === false ? { openBrowserOnConfirm: false } : {}),
      ...(value.copyCodeOnConfirm === false ? { copyCodeOnConfirm: false } : {}),
      ...(intervalSeconds !== undefined ? { intervalSeconds } : {}),
      ...(expiresInSeconds !== undefined ? { expiresInSeconds } : {}),
    };
  }
  if (value.type === "info") {
    const message = sanitizePublicMessage(value.message, "");
    if (!message) return undefined;
    const links = Array.isArray(value.links)
      ? value.links.slice(0, 10).flatMap((entry) => {
          if (typeof entry !== "object" || entry === null) return [];
          const link = entry as Record<string, unknown>;
          const url = isWebUrl(link.url);
          if (!url) return [];
          const label = safeText(link.label, 240);
          return [{ url, ...(label ? { label } : {}) }];
        })
      : undefined;
    return { type: "info", message, ...(links && links.length > 0 ? { links } : {}) };
  }
  if (value.type === "progress") {
    const message = sanitizePublicMessage(value.message, "");
    if (!message) return undefined;
    return { type: "progress", message };
  }
  return undefined;
}

function callbackUriFor(accepts: unknown, appOrigin: string, loginId: string): string | undefined {
  if (typeof accepts !== "object" || accepts === null) return undefined;
  const value = accepts as Record<string, unknown>;
  let origin: URL;
  try {
    origin = new URL(appOrigin);
  } catch {
    return undefined;
  }
  if (origin.protocol !== "http:" && origin.protocol !== "https:") return undefined;
  const loopback =
    origin.protocol === "http:" &&
    (origin.hostname === "localhost" || origin.hostname === "127.0.0.1") &&
    origin.port.length > 0;
  if (value.type === "exact") return undefined;
  if (value.type === "loopback") {
    if (!loopback) return undefined;
    if (typeof value.path === "string" && value.path !== PI_AUTH_CALLBACK_PATH) return undefined;
  } else if (value.type === "any") {
    if (!(origin.protocol === "https:" || loopback)) return undefined;
  } else {
    return undefined;
  }
  const uri = new URL(PI_AUTH_CALLBACK_PATH, origin.origin);
  uri.searchParams.set("login", loginId);
  return uri.toString();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message)
    return sanitizePublicMessage(error.message, fallback);
  return fallback;
}

export class PiLoginManager {
  private readonly sessions = new Map<string, LoginSession>();
  private readonly options: Required<PiLoginManagerOptions>;

  constructor(options: PiLoginManagerOptions) {
    this.options = {
      createRuntime: (projectId) => options.createRuntime(projectId),
      appOrigin: options.appOrigin ?? "http://localhost:3000",
      now: options.now ?? Date.now,
      terminalTtlMs: options.terminalTtlMs ?? 5 * 60_000,
      activeTtlMs: options.activeTtlMs ?? 15 * 60_000,
      maxActivePerProject: options.maxActivePerProject ?? 8,
      randomId: options.randomId ?? randomToken,
    };
  }

  private touch(session: LoginSession): void {
    session.updatedAt = this.options.now();
  }

  private prune(): void {
    const now = this.options.now();
    for (const [id, session] of this.sessions) {
      const terminal = session.status !== "starting" && session.status !== "pending";
      if (terminal && now - session.updatedAt > this.options.terminalTtlMs) {
        this.sessions.delete(id);
      } else if (!terminal && now - session.createdAt > this.options.activeTtlMs) {
        this.cancelSession(session);
      }
    }
  }

  private ownedSession(owner: PiLoginOwner, loginId: string): LoginSession {
    this.prune();
    const session = this.sessions.get(loginId);
    if (!session || session.projectId !== owner.projectId || session.userId !== owner.userId) {
      throw new ProjectPiError("not_found", "登录会话不存在或已过期。");
    }
    return session;
  }

  private releaseRedirect(session: LoginSession, error?: Error): void {
    const redirect = session.redirect;
    if (!redirect) return;
    session.redirect = undefined;
    redirect.cleanup();
    if (!redirect.settled) {
      redirect.settled = true;
      redirect.reject(error ?? new Error("OAuth redirect closed"));
    }
  }

  private releasePrompt(session: LoginSession, error?: Error): void {
    const prompt = session.prompt;
    if (!prompt) return;
    session.prompt = undefined;
    prompt.cleanup();
    prompt.reject(error ?? new Error("Login prompt cancelled"));
  }

  private snapshotOf(session: LoginSession): PiLoginSnapshot {
    return piLoginSnapshotSchema.parse({
      loginId: session.id,
      providerId: session.providerId,
      authType: session.authType,
      status: session.status,
      events: session.events.slice(-50),
      prompt: session.prompt?.prompt ?? null,
      ...(session.redirect?.uri ? { redirectUri: session.redirect.uri } : {}),
      ...(session.error ? { error: session.error } : {}),
      ...(session.credential ? { credential: session.credential } : {}),
      updatedAt: session.updatedAt,
    });
  }

  private async createPrompt(session: LoginSession, raw: unknown): Promise<string> {
    const signal = (raw as { signal?: AbortSignal } | null)?.signal;
    if (session.controller.signal.aborted || signal?.aborted) {
      throw new Error("Login cancelled");
    }
    const sanitized = sanitizePrompt(raw);
    if (!sanitized) throw new Error("不支持的登录提示类型");
    if (session.prompt) throw new Error("已有待处理的登录提示");
    const id = this.options.randomId("prompt");
    const waiter = deferred<string>();
    const prompt: PiLoginPrompt = { id, ...sanitized } as PiLoginPrompt;
    const onAbort = () => {
      if (session.prompt?.id !== id) return;
      session.prompt = undefined;
      cleanup();
      waiter.reject(new Error("Login cancelled"));
      this.touch(session);
    };
    const signals = [session.controller.signal, signal].filter(
      (entry): entry is AbortSignal => entry !== undefined,
    );
    const cleanup = () => {
      for (const entry of signals) entry.removeEventListener("abort", onAbort);
    };
    for (const entry of signals) entry.addEventListener("abort", onAbort, { once: true });
    session.prompt = {
      id,
      prompt,
      resolve: waiter.resolve,
      reject: waiter.reject,
      cleanup,
    };
    this.touch(session);
    return waiter.promise;
  }

  private notify(session: LoginSession, raw: unknown): void {
    if (session.controller.signal.aborted) return;
    if (session.status !== "starting" && session.status !== "pending") return;
    const event = sanitizeEvent(raw);
    if (!event) return;
    session.events.push(event);
    if (session.events.length > 100) session.events.splice(0, session.events.length - 100);
    this.touch(session);
  }

  private async catchRedirect(session: LoginSession, raw: unknown): Promise<unknown> {
    if (session.controller.signal.aborted) return undefined;
    if (typeof raw !== "object" || raw === null) return undefined;
    const request = raw as Record<string, unknown>;
    const requestSignal = request.signal;
    if (!(requestSignal instanceof AbortSignal) || requestSignal.aborted) return undefined;
    const uri = callbackUriFor(request.accepts, this.options.appOrigin, session.id);
    if (!uri) return undefined;
    this.releaseRedirect(session, new Error("OAuth redirect replaced"));
    const waiter = deferred<string>();
    void waiter.promise.catch(() => undefined);
    const state = typeof request.state === "string" ? request.state : undefined;
    const redirect: RedirectWaiter = {
      uri,
      state,
      requestSignal,
      resolve: waiter.resolve,
      reject: waiter.reject,
      cleanup: () => {
        requestSignal.removeEventListener("abort", onAbort);
      },
      settled: false,
    };
    const onAbort = () => {
      if (session.redirect !== redirect) return;
      session.redirect = undefined;
      redirect.cleanup();
      if (!redirect.settled) {
        redirect.settled = true;
        redirect.reject(new Error("OAuth redirect closed"));
      }
      this.touch(session);
    };
    requestSignal.addEventListener("abort", onAbort, { once: true });
    session.redirect = redirect;
    session.redirectUri = uri;
    this.touch(session);
    return {
      uri,
      wait: () => waiter.promise,
    };
  }

  private async runLogin(session: LoginSession, runtime: PiRuntime): Promise<void> {
    session.status = "pending";
    this.touch(session);
    const interaction = {
      signal: session.controller.signal,
      prompt: (raw: unknown) => this.createPrompt(session, raw),
      notify: (event: unknown) => this.notify(session, event),
      catchRedirect: (request: unknown) => this.redirectPromise(session, request),
    };
    try {
      const credential = await runtime.login(session.providerId, session.authType, interaction);
      if (session.controller.signal.aborted) {
        session.status = "cancelled";
        session.error = undefined;
        this.releasePrompt(session);
        this.releaseRedirect(session);
        this.touch(session);
        return;
      }
      try {
        await runtime.refresh({ allowNetwork: false, providers: [session.providerId] });
      } catch {
        // 凭据已经写入；目录刷新失败留给下一次目录读取重新构建。
      }
      if (session.controller.signal.aborted) {
        session.status = "cancelled";
        session.error = undefined;
        this.releasePrompt(session);
        this.releaseRedirect(session);
        this.touch(session);
        return;
      }
      session.credential = sanitizeCredentialSummary(credential as PiCredentialLike);
      session.status = "completed";
      session.error = undefined;
      this.releasePrompt(session);
      this.releaseRedirect(session);
      this.touch(session);
    } catch (error) {
      if (session.controller.signal.aborted) {
        session.status = "cancelled";
        session.error = undefined;
      } else {
        session.status = "failed";
        session.error = errorMessage(error, "Provider 登录失败，请稍后重试。");
      }
      this.releasePrompt(session);
      this.releaseRedirect(session);
      this.touch(session);
    } finally {
      await runtime.settleCredentialWrites?.().catch(() => undefined);
      await runtime.dispose?.().catch(() => undefined);
    }
  }

  private redirectPromise(session: LoginSession, raw: unknown): Promise<unknown> {
    return this.catchRedirect(session, raw);
  }

  async start(
    owner: PiLoginOwner,
    providerId: string,
    authType: PiAuthType,
  ): Promise<PiLoginSnapshot> {
    this.prune();
    let active = 0;
    for (const session of this.sessions.values()) {
      if (
        session.projectId === owner.projectId &&
        session.userId === owner.userId &&
        (session.status === "starting" || session.status === "pending")
      ) {
        active += 1;
      }
    }
    if (active >= this.options.maxActivePerProject) {
      throw new ProjectPiError("conflict", "当前 Project 有太多进行中的登录，请先完成或取消。");
    }
    const runtime = await this.options.createRuntime(owner.projectId);
    const provider: PiRuntimeProvider | undefined = runtime.getProvider(providerId);
    const method = provider
      ? authType === "oauth"
        ? provider.auth?.oauth
        : provider.auth?.apiKey
      : undefined;
    if (!provider) {
      await runtime.dispose?.().catch(() => undefined);
      throw new ProjectPiError("not_found", "Provider 不存在。");
    }
    if (!method || typeof method.login !== "function") {
      await runtime.dispose?.().catch(() => undefined);
      throw new ProjectPiError(
        "validation_failed",
        authType === "oauth"
          ? "该 Provider 不支持 OAuth 登录。"
          : "该 Provider 不支持 API Key 登录。",
      );
    }
    const id = this.options.randomId("login");
    const now = this.options.now();
    const session: LoginSession = {
      id,
      userId: owner.userId,
      projectId: owner.projectId,
      providerId,
      authType,
      status: "starting",
      events: [],
      controller: new AbortController(),
      runtime,
      createdAt: now,
      updatedAt: now,
    };
    this.sessions.set(id, session);
    void this.runLogin(session, runtime);
    return this.snapshotOf(session);
  }

  get(owner: PiLoginOwner, loginId: string): PiLoginSnapshot {
    return this.snapshotOf(this.ownedSession(owner, loginId));
  }

  answer(owner: PiLoginOwner, loginId: string, promptId: string, answer: string): PiLoginSnapshot {
    const session = this.ownedSession(owner, loginId);
    if (session.status !== "starting" && session.status !== "pending") {
      throw new ProjectPiError("conflict", "登录会话已经结束。");
    }
    const prompt = session.prompt;
    if (!prompt || prompt.id !== promptId) {
      throw new ProjectPiError("conflict", "登录提示已失效，请等待最新状态。");
    }
    const value = answer.trim();
    if (!value) throw new ProjectPiError("validation_failed", "输入内容不能为空。");
    if (prompt.prompt.type === "select") {
      if (!prompt.prompt.options.some((option) => option.id === value)) {
        throw new ProjectPiError("validation_failed", "请选择列出的登录方式。");
      }
    }
    if (value.length > 16_000) throw new ProjectPiError("validation_failed", "输入内容过长。");
    session.prompt = undefined;
    prompt.cleanup();
    this.touch(session);
    prompt.resolve(value);
    return this.snapshotOf(session);
  }

  cancel(owner: PiLoginOwner, loginId: string): PiLoginSnapshot {
    const session = this.ownedSession(owner, loginId);
    this.cancelSession(session);
    return this.snapshotOf(session);
  }

  private cancelSession(session: LoginSession): void {
    if (
      session.status === "completed" ||
      session.status === "failed" ||
      session.status === "cancelled"
    ) {
      return;
    }
    if (!session.controller.signal.aborted) session.controller.abort();
    session.status = "cancelled";
    session.error = undefined;
    this.releasePrompt(session, new Error("Login cancelled"));
    this.releaseRedirect(session, new Error("Login cancelled"));
    this.touch(session);
  }

  completeRedirect(loginId: string, requestUrl: string): PiRedirectCompletion {
    const session = this.sessions.get(loginId);
    if (!session || !session.redirect) return { kind: "missing", status: 404 };
    const redirect = session.redirect;
    if (session.controller.signal.aborted) return { kind: "missing", status: 404 };
    if (redirect.settled) return { kind: "already_handled", status: 409 };
    let url: URL;
    try {
      url = new URL(requestUrl);
    } catch {
      return { kind: "invalid", status: 400, message: "无效的回调地址。" };
    }
    if (redirect.state !== undefined && url.searchParams.get("state") !== redirect.state) {
      return { kind: "state_mismatch", status: 400 };
    }
    redirect.settled = true;
    session.redirect = undefined;
    redirect.cleanup();
    this.touch(session);
    const providerError = url.searchParams.get("error");
    const description = url.searchParams.get("error_description");
    redirect.resolve(url.toString());
    if (providerError) {
      return {
        kind: "provider_error",
        status: 400,
        message: sanitizePublicMessage(description ?? providerError, "Provider 拒绝了这次登录。"),
        projectId: session.projectId,
      };
    }
    if (!url.searchParams.get("code")) {
      return { kind: "missing_code", status: 400, projectId: session.projectId };
    }
    return { kind: "success", status: 200, projectId: session.projectId };
  }
}

let defaultManager: PiLoginManager | undefined;

export function getPiLoginManager(): PiLoginManager {
  if (!defaultManager) {
    defaultManager = new PiLoginManager({
      createRuntime: async (projectId) => {
        const base = await createProjectPiRuntime(projectId, { writableAuth: true });
        return base.runtime;
      },
      appOrigin: config.APP_ORIGIN,
    });
  }
  return defaultManager;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function htmlResponse(
  status: number,
  title: string,
  message: string,
  projectId?: string,
): Response {
  const safeProjectId = projectId ? encodeURIComponent(projectId) : undefined;
  const link = safeProjectId
    ? `<p><a href="/projects/${safeProjectId}/settings?tab=models">返回 Pi 模型设置</a></p>`
    : "";
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
:root { color-scheme: light dark; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; font-family: ui-sans-serif, system-ui, sans-serif; }
main { width: min(26rem, calc(100vw - 2rem)); border: 1px solid color-mix(in srgb, CanvasText 18%, transparent); border-radius: 12px; padding: 1.5rem; }
h1 { margin: 0 0 0.75rem; font-size: 1.05rem; }
p { margin: 0.5rem 0 0; font-size: 0.875rem; line-height: 1.6; }
a { color: inherit; }
</style>
</head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(message)}</p>
${link}
</main>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

export function handlePiAuthCallback(request: Request): Response {
  const url = new URL(request.url);
  const loginId = url.searchParams.get("login");
  if (!loginId)
    return htmlResponse(404, "登录回调无效", "缺少登录会话标识，请返回应用重新发起登录。");
  const outcome = getPiLoginManager().completeRedirect(loginId, request.url);
  switch (outcome.kind) {
    case "missing":
      return htmlResponse(
        404,
        "登录回调已失效",
        "这次登录已结束或已取消，请返回应用重新发起登录。",
      );
    case "already_handled":
      return htmlResponse(409, "登录回调已处理", "这个回调已经处理过，请返回应用查看登录状态。");
    case "invalid":
      return htmlResponse(400, "登录回调无效", outcome.message);
    case "state_mismatch":
      return htmlResponse(
        400,
        "登录回调校验失败",
        "回调中的 state 与本次登录不匹配，已拒绝处理。请返回应用重新发起登录。",
      );
    case "provider_error":
      return htmlResponse(400, "登录未完成", outcome.message, outcome.projectId);
    case "missing_code":
      return htmlResponse(
        400,
        "登录回调缺少授权码",
        "Provider 没有返回授权码，请返回应用重新发起登录。",
        outcome.projectId,
      );
    case "success":
      return htmlResponse(
        200,
        "登录完成",
        "Provider 授权回调已接收，请返回 Sprout 的 Pi 模型设置对话框完成保存。",
        outcome.projectId,
      );
  }
}
