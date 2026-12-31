import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { useState } from "react";
import { AdminSetupView } from "../components/auth/admin-auth-view";
import type { AdminSetupValues } from "../components/auth/admin-auth-view";
import { ID_PREFIXES, newId } from "../contracts/ids";
import type { AppError } from "../contracts/result";
import { toAppError } from "../contracts/result";
import { safeReturnTarget } from "../lib/return-target";
import { clearOfflineReads } from "../lib/pwa";
import { headTitle } from "../lib/page-title";
import {
  getInstanceEntryGateFn,
  initializeAdministratorFn,
} from "../server/functions/instance-setup";
import { getSessionInfo } from "../server/session";

type SetupSearch = { next?: string };

export const Route = createFileRoute("/setup")({
  head: () => headTitle("初始化"),
  validateSearch: (search: Record<string, unknown>): SetupSearch => {
    const next = safeReturnTarget(search.next);
    return next === "/" ? {} : { next };
  },
  beforeLoad: async ({ search }) => {
    if (import.meta.env.SSR) return;
    const gate = await getInstanceEntryGateFn();
    if (gate.setup === "closed") {
      if (search.next) {
        const result = await getSessionInfo();
        if (result.ok && result.data) throw redirect({ href: safeReturnTarget(search.next) });
      }
      throw notFound();
    }
  },
  component: Setup,
});

function Setup() {
  const { next } = Route.useSearch();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string> | undefined>();

  async function submit(values: AdminSetupValues) {
    if (pending) return;
    setPending(true);
    setError(null);
    setFieldErrors(undefined);
    try {
      const result = await initializeAdministratorFn({ data: values });
      if (!result.ok) {
        if (result.error.code === "conflict") {
          window.location.assign("/login");
          return;
        }
        setError(result.error);
        setFieldErrors(result.fieldErrors);
        return;
      }
      clearOfflineReads();
      if (result.data.signedIn) {
        window.location.assign(safeReturnTarget(next));
        return;
      }
      const params = new URLSearchParams({ notice: "admin-created" });
      if (next) params.set("next", next);
      window.location.assign(`/login?${params.toString()}`);
    } catch (cause) {
      setError(toAppError(cause, newId(ID_PREFIXES.request)));
    } finally {
      setPending(false);
    }
  }

  return (
    <AdminSetupView
      pending={pending}
      error={error}
      fieldErrors={fieldErrors}
      onSubmit={(values) => void submit(values)}
    />
  );
}
