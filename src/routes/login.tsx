import { createFileRoute, redirect } from "@tanstack/react-router";
import { useState } from "react";
import { safeReturnTarget } from "../lib/return-target";
import { LoginView } from "../components/auth/login-view";
import type { LoginValues } from "../components/auth/login-view";
import type { AppError } from "../contracts/result";
import { toAppError } from "../contracts/result";
import { ID_PREFIXES, newId } from "../contracts/ids";
import { getDevLoginStatus } from "../server/dev-login";
import { getInstanceEntryGateFn } from "../server/functions/instance-setup";
import { authenticate, getSessionInfo } from "../server/session";
import { clearOfflineReads } from "../lib/pwa";
import { headTitle } from "../lib/page-title";

const LOGIN_NOTICES = {
  "admin-created": "管理员账号已创建，请使用新密码登录。",
  "password-updated": "密码已更新，请使用新密码登录。",
} as const;
type LoginNotice = keyof typeof LOGIN_NOTICES;

type LoginSearch = { next?: string; notice?: LoginNotice };

export const Route = createFileRoute("/login")({
  head: () => headTitle("登录"),
  validateSearch: (search: Record<string, unknown>): LoginSearch => {
    const next = safeReturnTarget(search.next);
    const notice =
      typeof search.notice === "string" && search.notice in LOGIN_NOTICES
        ? (search.notice as LoginNotice)
        : undefined;
    return {
      ...(next === "/" ? {} : { next }),
      ...(notice ? { notice } : {}),
    };
  },
  beforeLoad: async ({ search }) => {
    if (import.meta.env.SSR) return;
    const gate = await getInstanceEntryGateFn();
    if (gate.setup === "open") {
      throw redirect({
        to: "/setup",
        search: search.next ? { next: search.next } : {},
      });
    }
    const result = await getSessionInfo();
    if (result.ok && result.data) throw redirect({ href: safeReturnTarget(search.next) });
  },
  loader: async () => {
    const status = await getDevLoginStatus();
    return status.ok && status.data.enabled ? status.data.href : null;
  },
  component: Login,
});

/** 认证边界在 server function：这里只把结果映射成 pending 与可追踪错误。 */
function Login() {
  const devLoginHref = Route.useLoaderData();
  const { next, notice } = Route.useSearch();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<AppError | null>(null);

  async function submit(values: LoginValues) {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      const result = await authenticate({
        data: {
          action: "login",
          email: values.email,
          password: values.password,
        },
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      clearOfflineReads();
      window.location.assign(safeReturnTarget(next));
    } catch (cause) {
      setError(toAppError(cause, newId(ID_PREFIXES.request)));
    } finally {
      setPending(false);
    }
  }

  return (
    <LoginView
      pending={pending}
      error={error}
      notice={notice ? LOGIN_NOTICES[notice] : null}
      onSubmit={(values) => void submit(values)}
      devLoginHref={devLoginHref}
    />
  );
}
