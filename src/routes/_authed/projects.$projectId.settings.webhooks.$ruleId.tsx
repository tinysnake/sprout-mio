import { createFileRoute } from "@tanstack/react-router";
import { AutomationEditor, ruleEditorSearch } from "../../components/project/automation-settings";
import { headTitle, projectPageTitle } from "../../lib/page-title";

export const Route = createFileRoute("/_authed/projects/$projectId/settings/webhooks/$ruleId")({
  validateSearch: ruleEditorSearch,
  head: ({ matches }) => headTitle(projectPageTitle("编辑Webhook", matches)),
  component: EditRulePage,
});
function EditRulePage() {
  const { projectId, ruleId } = Route.useParams();
  const { chat } = Route.useSearch();
  return <AutomationEditor projectId={projectId} kind="webhooks" ruleId={ruleId} chat={chat} />;
}
