import { createFileRoute } from "@tanstack/react-router";
import { ApprovalCardDetailLive } from "../../components/approvals/approval-detail";

export const Route = createFileRoute("/_authed/projects/$projectId/approvals/$cardId")({
  component: ApprovalCardDetailPage,
});

function ApprovalCardDetailPage() {
  const { cardId } = Route.useParams();
  return <ApprovalCardDetailLive cardId={cardId} />;
}
