import { createFileRoute } from "@tanstack/react-router";
import { ApprovalWorkspace } from "../../components/approvals/approval-workspace";
import { approvalSearchSchema } from "../../components/approvals/approval-route-search";
import { headTitle, projectPageTitle } from "../../lib/page-title";

export const Route = createFileRoute("/_authed/projects/$projectId/inbox")({
  validateSearch: (search) => approvalSearchSchema.parse(search),
  head: ({ matches }) => headTitle(projectPageTitle("Inbox", matches)),
  component: ApprovalsLayout,
});

function ApprovalsLayout() {
  const { projectId } = Route.useParams();
  const { view } = Route.useSearch();
  return <ApprovalWorkspace projectId={projectId} view={view ?? "current"} />;
}
