import { createFileRoute } from "@tanstack/react-router";
import { AutomationEditor, ruleEditorSearch } from "../../components/project/automation-settings";
import { headTitle, projectPageTitle } from "../../lib/page-title";

export const Route = createFileRoute("/_authed/projects/$projectId/settings/cron/$ruleId")({
  validateSearch: ruleEditorSearch,
  head: ({ matches }) => headTitle(projectPageTitle("编辑定时规则", matches)),
  component: EditRulePage,
});
function EditRulePage() {
  const { projectId, ruleId } = Route.useParams();
  const { chat } = Route.useSearch();
  return <AutomationEditor projectId={projectId} kind="cron" ruleId={ruleId} chat={chat} />;
}
