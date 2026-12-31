import { createFileRoute, useRouterState } from "@tanstack/react-router";
import { ApprovalCardDetailLive } from "../../components/approvals/approval-detail";
import { headTitle, projectNameFromMatches, projectPageTitle } from "../../lib/page-title";

export const Route = createFileRoute("/_authed/projects/$projectId/inbox/$cardId")({
  head: ({ matches }) => headTitle(projectPageTitle("Inbox", matches)),
  component: ApprovalCardDetailPage,
});

function ApprovalCardDetailPage() {
  const { cardId } = Route.useParams();
  const projectName = useRouterState({ select: (state) => projectNameFromMatches(state.matches) });
  return <ApprovalCardDetailLive cardId={cardId} projectName={projectName} />;
}
