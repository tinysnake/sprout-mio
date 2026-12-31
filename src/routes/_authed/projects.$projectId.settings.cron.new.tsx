import { createFileRoute } from "@tanstack/react-router";
import { AutomationEditor } from "../../components/project/automation-settings";
import { headTitle, projectPageTitle } from "../../lib/page-title";

export const Route = createFileRoute("/_authed/projects/$projectId/settings/cron/new")({
  head: ({ matches }) => headTitle(projectPageTitle("新建定时规则", matches)),
  component: NewRulePage,
});
function NewRulePage() {
  const { projectId } = Route.useParams();
  return <AutomationEditor projectId={projectId} kind="cron" />;
}
