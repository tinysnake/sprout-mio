import { createFileRoute, Outlet } from "@tanstack/react-router";
import { headTitle, projectPageTitle } from "../../lib/page-title";

export const Route = createFileRoute("/_authed/projects/$projectId/settings")({
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    tab?: "general" | "extensions" | "skills" | "mcp" | "webhooks" | "cron" | "feishu";
  } => ({
    tab:
      search.tab === "extensions" ||
      search.tab === "skills" ||
      search.tab === "mcp" ||
      search.tab === "webhooks" ||
      search.tab === "cron" ||
      search.tab === "feishu"
        ? search.tab
        : "general",
  }),
  head: ({ matches }) => headTitle(projectPageTitle("Project settings", matches)),
  component: Outlet,
});
