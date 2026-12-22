import { createFileRoute } from "@tanstack/react-router";
import { ApprovalWorkspace } from "../../components/approvals/approval-workspace";
import { approvalSearchSchema } from "../../components/approvals/approval-route-search";

export const Route = createFileRoute("/_authed/projects/$projectId/approvals")({
  validateSearch: (search) => approvalSearchSchema.parse(search),
  component: ApprovalsLayout,
});

function ApprovalsLayout() {
  const { projectId } = Route.useParams();
  const { view } = Route.useSearch();
  return <ApprovalWorkspace projectId={projectId} view={view ?? "current"} />;
}
