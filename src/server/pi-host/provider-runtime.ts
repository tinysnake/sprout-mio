import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { resolveHostAgentDir } from "./models";
import { projectPiProfileDirectory } from "../../lib/pi-instance-path";
import type { PiAuthStatus, PiCredentialSummary } from "../../contracts/project-pi";

export type PiCredentialLike = {
  type: string;
  key?: string;
  [key: string]: unknown;
};

export type PiCredentialInfo = {
  providerId: string;
  type: string;
};

export type PiCredentialStore = {
  read(
    providerId: string,
    options?: { signal?: AbortSignal },
  ): Promise<PiCredentialLike | undefined>;
  list(options?: { signal?: AbortSignal }): Promise<readonly PiCredentialInfo[]>;
  modify(
    providerId: string,
    update: (current: PiCredentialLike | undefined) => Promise<PiCredentialLike | undefined>,
    options?: { signal?: AbortSignal },
  ): Promise<PiCredentialLike | undefined>;
  delete(providerId: string, options?: { signal?: AbortSignal }): Promise<void>;
};

export type PiRuntimeProvider = {
  id: string;
  name: string;
  baseUrl?: string;
  auth?: {
    apiKey?: { name?: string; login?: unknown };
    oauth?: {
      name?: string;
      loginLabel?: string;
      signedInLabel?: string;
      login?: unknown;
    };
  };
  getModels(): readonly { id: string; provider: string; [key: string]: unknown }[];
};

export type PiRuntime = {
  getProviders(): readonly PiRuntimeProvider[];
  getProvider(id: string): PiRuntimeProvider | undefined;
  getModels(
    providerId?: string,
  ): readonly { id: string; provider: string; [key: string]: unknown }[];
  getProviderAuthStatus(providerId: string): PiAuthStatus;
  getError?(): string | undefined;
  listCredentials(options?: { signal?: AbortSignal }): Promise<readonly PiCredentialInfo[]>;
  login(
    providerId: string,
    type: "api_key" | "oauth",
    interaction: {
      signal: AbortSignal;
      prompt(prompt: unknown): Promise<string>;
      notify(event: unknown): void;
      catchRedirect?(request: unknown): Promise<unknown>;
    },
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  logout(providerId: string, options?: { signal?: AbortSignal }): Promise<void>;
  refresh(options?: {
    allowNetwork?: boolean;
    providers?: string[];
    signal?: AbortSignal;
  }): Promise<unknown>;
  settleCredentialWrites?(): Promise<void>;
  dispose(): Promise<void>;
};

export type PiBaseRuntime = {
  root: string;
  sdk: unknown;
  runtime: PiRuntime;
  defaults: Record<string, unknown>;
  credentials: PiCredentialStore;
  builtinProviderIds: string[];
};

type RuntimeModule = {
  createPiModelBaseRuntime(config: {
    agentDir: string;
    profileDir: string;
    authMode?: "readonly" | "writable";
  }): Promise<PiBaseRuntime>;
  readPiBuiltinProviderIds(agentDir: string): Promise<string[]>;
  createPiProfileAuthStorage(config: {
    agentDir: string;
    profileDir: string;
    writable?: boolean;
  }): Promise<PiCredentialStore>;
  hasConfiguredMagpieProvider(profileDir: string): boolean;
};

async function runtimeModule(): Promise<RuntimeModule> {
  const url = pathToFileURL(resolve("scripts/pi-model-runtime.mjs")).href;
  return (await import(/* @vite-ignore */ url)) as RuntimeModule;
}

export async function createProjectPiRuntime(
  projectId: string,
  options: { writableAuth?: boolean } = {},
): Promise<PiBaseRuntime> {
  const module = await runtimeModule();
  return module.createPiModelBaseRuntime({
    agentDir: resolveHostAgentDir(),
    profileDir: projectPiProfileDirectory(projectId),
    authMode: options.writableAuth ? "writable" : "readonly",
  });
}

export async function readProjectPiBuiltinProviderIds(): Promise<string[]> {
  const module = await runtimeModule();
  return module.readPiBuiltinProviderIds(resolveHostAgentDir());
}

export async function hasProjectPiMagpieProvider(projectId: string): Promise<boolean> {
  const module = await runtimeModule();
  return module.hasConfiguredMagpieProvider(projectPiProfileDirectory(projectId));
}

export async function openProjectPiCredentialStore(
  projectId: string,
  options: { writable?: boolean } = {},
): Promise<PiCredentialStore> {
  const module = await runtimeModule();
  return module.createPiProfileAuthStorage({
    agentDir: resolveHostAgentDir(),
    profileDir: projectPiProfileDirectory(projectId),
    writable: options.writable !== false,
  });
}

const SECRET_PATTERNS = [
  /\bBearer\s+\S+/gi,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization)\s*["':=]+\s*\S+/gi,
];

/** 只输出展示文案，绝不把凭据原值（包括 key、access、refresh）带回浏览器。 */
export function sanitizeCredentialSummary(
  credential: PiCredentialLike | undefined,
): PiCredentialSummary | undefined {
  if (!credential) return undefined;
  if (credential.type === "oauth") {
    let account: string | undefined;
    for (const field of ["email", "account", "accountId"] as const) {
      const value = credential[field];
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (
          trimmed.length > 0 &&
          trimmed.length <= 160 &&
          !/[\p{Cc}]/u.test(trimmed) &&
          !trimmed.startsWith("eyJ") &&
          !/Bearer/i.test(trimmed)
        ) {
          account = trimmed;
          break;
        }
      }
    }
    const expires = credential.expires;
    return {
      type: "oauth",
      masked: "••••••••",
      ...(account ? { account } : {}),
      ...(typeof expires === "number" && Number.isFinite(expires) && expires > 0
        ? { expiresAt: Math.floor(expires) }
        : {}),
    };
  }
  const key = typeof credential.key === "string" ? credential.key : "";
  return {
    type: "api_key",
    masked: key.length >= 8 ? `••••••••${key.slice(-4)}` : "••••••••",
  };
}

export function sanitizeProviderStatus(status: unknown): PiAuthStatus {
  if (typeof status !== "object" || status === null) return { configured: false };
  const value = status as Record<string, unknown>;
  const configured = value.configured === true;
  const source =
    typeof value.source === "string" && value.source.length > 0
      ? value.source.slice(0, 80)
      : undefined;
  const label =
    typeof value.label === "string" && value.label.length > 0
      ? value.label.slice(0, 120)
      : undefined;
  return {
    configured,
    ...(source ? { source } : {}),
    ...(label ? { label } : {}),
  };
}

export function sanitizePublicMessage(value: unknown, fallback = ""): string {
  if (typeof value !== "string") return fallback;
  let message = value
    .slice(0, 500)
    .replace(/[\p{Cc}]+/gu, " ")
    .trim();
  for (const pattern of SECRET_PATTERNS) message = message.replace(pattern, "[已隐藏]");
  return message || fallback;
}
