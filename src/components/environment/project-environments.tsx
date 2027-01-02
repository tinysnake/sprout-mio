import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import type { ProjectEnvironmentView } from "../../contracts/environment";
import { Icon } from "../ui/icon";
import { SettingsSection } from "../project/settings-section";
import {
  environmentKindLabel,
  LEASE_STATE_LABELS,
  RESOURCE_STATE_LABELS,
  WORKSPACE_CLEANLINESS_LABELS,
  workspaceCleanlinessReasonLabel,
} from "./labels";

type LeaseState = NonNullable<ProjectEnvironmentView["lease"]>["state"];
type CleanlinessState = NonNullable<ProjectEnvironmentView["cleanliness"]>["state"];

function leaseTone(state: LeaseState): string {
  if (state === "held") return "text-status-success";
  if (state === "fencing") return "text-status-warning";
  return "text-muted-foreground";
}

function cleanlinessTone(state: CleanlinessState): string {
  if (state === "clean") return "text-status-success";
  return "text-status-warning";
}

/**
 * 需进一步排查：资源已丢失（lost），或 retained 工作空间无法判定是否干净（unknown）。
 * 这些条目不会被自动销毁，必须与普通条目一样可见，不能隐藏。
 */
export function needsInvestigation(environment: ProjectEnvironmentView): boolean {
  return environment.resource?.state === "lost" || environment.cleanliness?.state === "unknown";
}

function EnvironmentRows({
  projectId,
  environments,
}: {
  projectId: string;
  environments: ProjectEnvironmentView[];
}) {
  return (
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
                <span className="font-mono text-muted-foreground">{environment.environmentId}</span>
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
                {environment.cleanliness && (
                  <span>
                    保留判定{" "}
                    <span className={cleanlinessTone(environment.cleanliness.state)}>
                      {WORKSPACE_CLEANLINESS_LABELS[environment.cleanliness.state]}
                      {environment.cleanliness.reason
                        ? `（${workspaceCleanlinessReasonLabel(environment.cleanliness.reason)}）`
                        : ""}
                    </span>
                  </span>
                )}
              </div>
              {environment.resource?.state === "lost" && (
                <p className="mt-1 text-status-warning">资源已丢失，需进一步排查</p>
              )}
            </div>
            <Icon as={ChevronRight} className="shrink-0 text-muted-foreground" />
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function ProjectEnvironmentsSection({
  projectId,
  environments,
}: {
  projectId: string;
  environments: ProjectEnvironmentView[];
}) {
  const flagged = environments.filter(needsInvestigation);
  const regular = environments.filter((environment) => !needsInvestigation(environment));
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
        <div className="space-y-4">
          {regular.length > 0 && <EnvironmentRows projectId={projectId} environments={regular} />}
          {flagged.length > 0 && (
            <div className="space-y-2" data-testid="environments-needs-investigation">
              <div>
                <h4 className="text-xs font-medium text-status-warning">需进一步排查</h4>
                <p className="text-xs text-muted-foreground">
                  资源已丢失，或无法判定保留工作空间是否干净（unknown）。这些工作空间不会被自动销毁，请人工确认后再处理。
                </p>
              </div>
              <EnvironmentRows projectId={projectId} environments={flagged} />
            </div>
          )}
        </div>
      )}
    </SettingsSection>
  );
}
