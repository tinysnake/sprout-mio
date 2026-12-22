import { createFileRoute } from "@tanstack/react-router";
import { ApprovalPreviewCard } from "../../components/approvals/approval-detail";
import { useApprovalLive } from "../../components/approvals/approval-live";
import { ApprovalListModeContext } from "../../components/approvals/approval-mode";
import { useContext } from "react";

export const Route = createFileRoute("/_authed/projects/$projectId/approvals/")({
  component: ApprovalsIndex,
});

function ApprovalsIndex() {
  const { projectId } = Route.useParams();
  const live = useApprovalLive();
  const mode = useContext(ApprovalListModeContext);
  const dashboard = live?.dashboard ?? null;
  if (mode === "history") {
    return (
      <div
        data-testid="approval-preview-empty"
        className="mx-auto w-full max-w-[720px] px-5 pt-5 text-xs text-muted-foreground desktop:px-6"
      >
        从左侧选择一张归档卡片查看详情。
      </div>
    );
  }
  const card =
    dashboard?.blocking[0] ??
    dashboard?.nonBlocking[0] ??
    dashboard?.recent[0] ??
    null;
  return <ApprovalPreviewCard card={card} projectId={projectId} />;
}
