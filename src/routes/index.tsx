import { createFileRoute, redirect } from "@tanstack/react-router";
import { getInstanceEntryGateFn } from "../server/functions/instance-setup";
import { getProtectedSession } from "../server/session";
import { listProjectsFn } from "../server/functions/project";
import { readLastProjectId, resolveLastProjectId } from "../lib/last-project";

export const Route = createFileRoute("/")({
  beforeLoad: async () => {
    if (import.meta.env.SSR) return;
    const gate = await getInstanceEntryGateFn();
    if (gate.setup === "open") throw redirect({ to: "/setup" });
    const result = await getProtectedSession();
    if (!result.ok) {
      if (result.error.code === "unauthorized") throw redirect({ to: "/login" });
      throw new Error(result.error.message);
    }
    const projects = await listProjectsFn();
    const projectId = resolveLastProjectId(projects.ok ? projects.data : [], readLastProjectId());
    if (projectId) throw redirect({ to: "/projects/$projectId", params: { projectId } });
    throw redirect({ to: "/projects" });
  },
});
