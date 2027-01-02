import { createFileRoute, redirect } from "@tanstack/react-router";
import { getApprovalDashboardFn } from "../../server/functions/approval-card";
import { projectEntryView } from "../../lib/last-project";

export const Route = createFileRoute("/_authed/projects/$projectId/")({
  beforeLoad: async ({ params }) => {
    const projectId = params.projectId;
    const dashboard = await getApprovalDashboardFn({ data: { projectId } });
    const view = projectEntryView(dashboard.ok && dashboard.data.counts.unreadCards > 0);
    if (view === "inbox")
      throw redirect({ to: "/projects/$projectId/inbox", params: { projectId } });
    throw redirect({ to: "/projects/$projectId/chats", params: { projectId } });
  },
});
