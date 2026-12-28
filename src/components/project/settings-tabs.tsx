import { Link } from "@tanstack/react-router";
import { buttonVariants } from "../ui/button";

export function SettingsTabs({
  projectId,
  tab,
}: {
  projectId: string;
  tab: "general" | "extensions" | "skills" | "models" | "mcp" | "webhooks" | "cron" | "feishu";
}) {
  return (
    <nav
      aria-label="Project 设置分类"
      className="mb-6 flex flex-wrap gap-2 border-b border-border pb-4"
    >
      {(
        [
          { value: "general", label: "基础信息" },
          { value: "extensions", label: "Pi 扩展" },
          { value: "skills", label: "Pi 技能" },
          { value: "models", label: "Pi 模型" },
          { value: "mcp", label: "MCP" },
          { value: "webhooks", label: "Webhooks" },
          { value: "cron", label: "定时任务" },
          { value: "feishu", label: "飞书" },
        ] as const
      ).map((item) => (
        <Link
          key={item.value}
          to="/projects/$projectId/settings"
          params={{ projectId }}
          search={{ tab: item.value }}
          aria-current={tab === item.value ? "page" : undefined}
          className={buttonVariants({
            variant: tab === item.value ? "secondary" : "ghost",
            size: "sm",
          })}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );
}
