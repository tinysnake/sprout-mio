import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import type { ProjectEnvironmentView } from "../../contracts/environment";
import { Icon } from "../ui/icon";
import { SettingsSection } from "../project/settings-section";
import { environmentKindLabel, LEASE_STATE_LABELS, RESOURCE_STATE_LABELS } from "./labels";

type LeaseState = NonNullable<ProjectEnvironmentView["lease"]>["state"];

function leaseTone(state: LeaseState): string {
  if (state === "held") return "text-status-success";
  if (state === "fencing") return "text-status-warning";
  return "text-muted-foreground";
}

export function ProjectEnvironmentsSection({
  projectId,
  environments,
}: {
  projectId: string;
  environments: ProjectEnvironmentView[];
}) {
  return (
    <SettingsSection
      title="环境"
      description="当前 Project 绑定的执行环境。租约与资源由环境自己管理；切换环境类型不会自动删除旧资源。"
      testId="project-environments"
    >
      {environments.length === 0 ? (
        <p className="text-xs leading-6 text-muted-foreground">
          还没有工作空间。Agent 用 sprout_lease_acquire 申请租约时会新建工作空间。
        </p>
      ) : (
        <ul className="divide-y divide-border border-y border-border">
          {environments.map((environment) => (
            <li key={environment.environmentId}>
              <Link
                to="/projects/$projectId/environments/$environmentId"
                params={{ projectId, environmentId: environment.environmentId }}
                className="flex min-w-0 items-center gap-3 py-3.5 text-xs no-underline outline-none hover:bg-muted/40 focus-visible:bg-muted/40"
                data-testid={`environment-row-${environment.environmentId}`}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                    <span className="text-[13px] font-medium">
                      {environmentKindLabel(environment.kind)}
                    </span>
                    <span className="font-mono text-muted-foreground">
                      {environment.environmentId}
                    </span>
                    {environment.description && (
                      <span className="text-muted-foreground">· {environment.description}</span>
                    )}
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground">
                    <span>
                      租约{" "}
                      <span className={leaseTone(environment.lease?.state ?? "free")}>
                        {environment.lease
                          ? LEASE_STATE_LABELS[environment.lease.state]
                          : LEASE_STATE_LABELS.free}
                      </span>
                    </span>
                    <span>
                      资源{" "}
                      {environment.resource
                        ? RESOURCE_STATE_LABELS[environment.resource.state]
                        : "尚未创建"}
                    </span>
                  </div>
                </div>
                <Icon as={ChevronRight} className="shrink-0 text-muted-foreground" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </SettingsSection>
  );
}
