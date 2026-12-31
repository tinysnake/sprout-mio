import { createFileRoute, redirect } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { AdminResetView } from "../components/auth/admin-auth-view";
import type { AdminResetValues } from "../components/auth/admin-auth-view";
import { ID_PREFIXES, newId } from "../contracts/ids";
import type { AppError } from "../contracts/result";
import { toAppError } from "../contracts/result";
import { clearOfflineReads } from "../lib/pwa";
import { headTitle } from "../lib/page-title";
import {
  getInstanceEntryGateFn,
  redeemAdminPasswordResetFn,
} from "../server/functions/instance-setup";

export const Route = createFileRoute("/reset-password")({
  head: () => headTitle("重置密码"),
  beforeLoad: async () => {
    if (import.meta.env.SSR) return;
    const gate = await getInstanceEntryGateFn();
    if (gate.setup === "open") throw redirect({ to: "/setup" });
  },
  component: ResetPassword,
});

function readFragmentToken(): string | null {
  const token = new URLSearchParams(window.location.hash.slice(1)).get("token");
  return token && token.length > 0 && token.length <= 512 ? token : null;
}

function ResetPassword() {
  const [token, setToken] = useState<string | null | undefined>(undefined);
  const captured = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string> | undefined>();

  useEffect(() => {
    if (captured.current) return;
    captured.current = true;
    setToken(readFragmentToken());
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
  }, []);

  async function submit(values: AdminResetValues) {
    if (pending || !token) return;
    setPending(true);
    setError(null);
    setFieldErrors(undefined);
    try {
      const result = await redeemAdminPasswordResetFn({
        data: { token, password: values.password, confirmPassword: values.confirmPassword },
      });
      if (!result.ok) {
        setError(result.error);
        setFieldErrors(result.fieldErrors);
        return;
      }
      clearOfflineReads();
      window.location.assign("/login?notice=password-updated");
    } catch (cause) {
      setError(toAppError(cause, newId(ID_PREFIXES.request)));
    } finally {
      setPending(false);
    }
  }

  if (token === undefined) return null;

  return (
    <AdminResetView
      pending={pending}
      error={error}
      fieldErrors={fieldErrors}
      tokenMissing={!token}
      onSubmit={(values) => void submit(values)}
    />
  );
}
