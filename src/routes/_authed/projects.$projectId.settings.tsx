import { createFileRoute, Outlet } from "@tanstack/react-router";

export const Route = createFileRoute("/_authed/projects/$projectId/settings")({
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    tab?:
      | "general"
      | "extensions"
      | "skills"
      | "models"
      | "mcp"
      | "webhooks"
      | "cron"
      | "feishu";
  } => ({
    tab:
      search.tab === "extensions" ||
      search.tab === "skills" ||
      search.tab === "models" ||
      search.tab === "mcp" ||
      search.tab === "webhooks" ||
      search.tab === "cron" ||
      search.tab === "feishu"
        ? search.tab
        : "general",
  }),
  component: Outlet,
});
