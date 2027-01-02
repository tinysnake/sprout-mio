import { Outlet, createFileRoute, redirect, useLocation, useRouter } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { safeReturnTarget } from "../lib/return-target";
import { AppShell, projectCreationFocusTarget } from "../components/layout/app-shell";
import { ConnectivityStatus } from "../components/layout/connectivity-status";
import { ProjectFormDialog } from "../components/project/project-form-dialog";
import { ResultError } from "../components/project/result-error";
import { ApprovalLiveProvider } from "../components/approvals/approval-live";
import { ApprovalCapsuleDock } from "../components/approvals/approval-capsule";
import { ToastHost } from "../components/ui/toast";
import { authenticate, getProtectedSession } from "../server/session";
import { createProjectFn, listProjectsFn } from "../server/functions/project";
import { getInstanceEntryGateFn } from "../server/functions/instance-setup";
import { clearOfflineReads } from "../lib/pwa";
import { pauseChangeStream } from "../lib/change-stream";
import { rememberLastProject } from "../lib/last-project";

export const Route = createFileRoute("/_authed")({
  beforeLoad: async ({ location }) => {
    if (import.meta.env.SSR) return { human: null };
    const gate = await getInstanceEntryGateFn();
    if (gate.setup === "open") {
      const next = safeReturnTarget(location.href);
      throw redirect(next === "/" ? { to: "/setup" } : { to: "/setup", search: { next } });
    }
    const result = await getProtectedSession();
    if (!result.ok) {
      if (result.error.code === "unauthorized") {
        const next = safeReturnTarget(location.href);
        throw redirect(next === "/" ? { to: "/login" } : { to: "/login", search: { next } });
      }
      throw new Error(result.error.message);
    }
    return { human: result.data };
  },
  loader: () => listProjectsFn(),
  component: AuthedLayout,
});

function AuthedLayout() {
  const { human } = Route.useRouteContext();
  const projects = Route.useLoaderData();
  const router = useRouter();
  const location = useLocation();
  const [pending, setPending] = useState(false);
  const [creationOpen, setCreationOpen] = useState(false);
  const creationOpener = useRef<HTMLElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const projectId = location.pathname.match(/^\/projects\/([^/]+)/)?.[1];
  const approvalProjectId =
    projects.ok && projects.data.some((project) => project.id === projectId)
      ? projectId
      : undefined;
  const inspectorOpen =
    /^\/projects\/[^/]+\/chats\/[^/]+$/.test(location.pathname) &&
    new URLSearchParams(location.searchStr).get("info") === "1";

  async function signOut() {
    if (pending) return;
    setPending(true);
    setError(null);
    const resumeChanges = pauseChangeStream();
    try {
      const result = await authenticate({ data: { action: "logout" } });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      clearOfflineReads();
      await router.invalidate();
      await router.navigate({ to: "/login" });
    } catch {
      setError("登出失败，请重试");
    } finally {
      resumeChanges();
      setPending(false);
    }
  }

  if (!human) return null;
  return (
    <ToastHost>
      <ApprovalLiveProvider projectId={approvalProjectId} enabled={!pending}>
        <AppShell
          projects={projects.ok ? projects.data : []}
          projectId={projectId}
          pathname={location.pathname}
          inspectorOpen={inspectorOpen}
          name={human.name}
          email={human.email}
          pending={pending}
          onSignOut={() => void signOut()}
          signOutError={error}
          onCreateProject={() => {
            creationOpener.current =
              document.activeElement instanceof HTMLElement ? document.activeElement : null;
            setCreationOpen(true);
          }}
        >
          <ProjectFormDialog
            open={creationOpen}
            onOpenChange={setCreationOpen}
            finalFocus={() => projectCreationFocusTarget(creationOpener.current)}
            submit={(values) => createProjectFn({ data: values })}
            onCreated={async (project) => {
              rememberLastProject(project.id);
              await router.invalidate({ sync: true });
              await router.navigate({
                to: "/projects/$projectId",
                params: { projectId: project.id },
              });
            }}
          />
          {!projects.ok && (
            <div className="shrink-0 p-4">
              <ResultError error={projects.error} testId="shell-projects-error" />
            </div>
          )}
          <ConnectivityStatus />
          <Outlet />
        </AppShell>
        {approvalProjectId ? <ApprovalCapsuleDock /> : null}
      </ApprovalLiveProvider>
    </ToastHost>
  );
}
