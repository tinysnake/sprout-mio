import { Link, createFileRoute, getRouteApi, useRouter } from "@tanstack/react-router";
import { ArrowLeft, ChevronRight } from "lucide-react";
import { PageBackLink } from "../../components/layout/page-back";
import { PageFrame } from "../../components/layout/page-frame";
import { ProjectAgentsPanel } from "../../components/info-hub/project-agents-panel";
import { TaskAssociations } from "../../components/tasks/task-associations";
import { holderNames } from "../../components/machine/project-lease-actions";
import { RemoteExecutionList } from "../../components/machine/remote-execution-panel";
import { listProjectExecutionsFn } from "../../server/functions/remote";
import type { ExecutionView } from "../../contracts/remote";
import { useEffect, useState } from "react";
import { MembershipSections } from "../../components/machine/membership-sections";
import { useMachineRelations } from "../../components/machine/use-machine-relations";
import { ProjectBasicInfoForm } from "../../components/project/project-basic-info-form";
import { WebhookSettings } from "../../components/project/webhook-settings";
import { CronSettings } from "../../components/project/cron-settings";
import { FeishuSettings } from "../../components/project/feishu-settings";
import { ProjectExtensionsPanel } from "../../components/project/project-extensions-panel";
import { ProjectModelsPanel } from "../../components/project/project-models-panel";
import { ProjectSkillsPanel } from "../../components/project/project-skills-panel";
import { ProjectMcpPanel } from "../../components/project/project-mcp-panel";
import { listProjectExtensionsFn } from "../../server/functions/project-extension";
import { listProjectMcpServersFn } from "../../server/functions/project-mcp";
import { ProjectFacts } from "../../components/project/project-facts";
import { SettingsSection } from "../../components/project/settings-section";
import { ProjectConfigForm } from "../../components/project-config/project-config-form";
import { ProjectEnvironmentsSection } from "../../components/environment/project-environments";
import { ProjectRepoPanel } from "../../components/project-config/project-repo-panel";
import { ResultError } from "../../components/project/result-error";
import { Icon } from "../../components/ui/icon";
import {
  getProjectProfileFn,
  previewProjectSourceFn,
  updateProjectProfileFn,
} from "../../server/functions/project-config";
import { listProjectEnvironmentsFn } from "../../server/functions/environments";
import { getProjectFn, updateProjectFn } from "../../server/functions/project";
import { listMachinesFn, saveProjectMachineBindingFn } from "../../server/functions/machine";
import { MachineBindingForm } from "../../components/machine/machine-binding-form";
import {
  getAgentInfoHubFn,
  getProjectInfoHubFn,
  refreshInfoHubFn,
} from "../../server/functions/info-hub";
import { getProjectRepoStateFn, prepareProjectRepoFn } from "../../server/functions/repository";
import { useExecutionWiring } from "../../lib/execution-wiring";
import {
  InfoHubLiveProvider,
  InfoHubPollingStatus,
  unwrapRefreshResult,
  useInfoHubLive,
} from "../../components/info-hub/info-hub-live";
import { SettingsTabs } from "../../components/project/settings-tabs";
import { mergeProjectMachines } from "../../components/info-hub/merge-info-hub";

export const Route = createFileRoute("/_authed/projects/$projectId/settings/")({
  loader: async ({ params }) => {
    const [
      project,
      profile,
      repo,
      infoHub,
      machines,
      executions,
      environments,
      projectExtensions,
      projectMcp,
    ] = await Promise.all([
      getProjectFn({ data: { projectId: params.projectId } }),
      getProjectProfileFn({ data: { projectId: params.projectId } }),
      getProjectRepoStateFn({ data: { projectId: params.projectId } }),
      getProjectInfoHubFn({ data: { projectId: params.projectId } }),
      listMachinesFn({ data: {} }),
      listProjectExecutionsFn({ data: { projectId: params.projectId } }),
      listProjectEnvironmentsFn({ data: { projectId: params.projectId } }),
      listProjectExtensionsFn({ data: { projectId: params.projectId } }),
      listProjectMcpServersFn({ data: { projectId: params.projectId } }),
    ]);
    return {
      project,
      profile,
      repo,
      infoHub,
      machines,
      executions,
      environments,
      projectExtensions,
      projectMcp,
    };
  },
  component: ProjectSettingsPage,
});

/**
 * 无 `project_profile` 行时领域服务返回默认分支 main，表单据此展示可编辑的当前值。
 * Project 的身份、协作配置、仓库来源与原有 Info Hub 查询都在这一页，
 * 没有独立的 Project 详情页。
 */
function ProjectSettingsPage() {
  const { tab = "general" } = getRouteApi("/_authed/projects/$projectId/settings").useSearch();
  const { profile, projectExtensions, projectMcp } = Route.useLoaderData();
  const { projectId } = Route.useParams();
  if (tab !== "general")
    return (
      <PageFrame
        title="Project settings"
        description="管理当前 Project 的 Pi 扩展、技能、模型、MCP 配置、自动化规则与飞书接入。"
        back={
          <PageBackLink to="/projects/$projectId/chats" params={{ projectId }}>
            <Icon as={ArrowLeft} />
            返回 Chats
          </PageBackLink>
        }
        testId="project-settings-page"
      >
        <SettingsTabs projectId={projectId} tab={tab} />
        {/* tabs 已有下边框，第一个小节的上边框会与它叠成两条线。 */}
        <div className="[&>section:first-child]:border-t-0">
          {tab === "extensions" ? (
            <ProjectExtensionsPanel
              key={projectId}
              projectId={projectId}
              initial={projectExtensions}
              fallbackEnvironmentKind={profile.ok ? profile.data.environmentKind : "remote_machine"}
            />
          ) : tab === "skills" ? (
            <ProjectSkillsPanel key={projectId} projectId={projectId} />
          ) : tab === "models" ? (
            <ProjectModelsPanel key={projectId} projectId={projectId} />
          ) : tab === "mcp" ? (
            <ProjectMcpPanel key={projectId} projectId={projectId} initial={projectMcp} />
          ) : tab === "webhooks" ? (
            <WebhookSettings key={projectId} projectId={projectId} />
          ) : tab === "cron" ? (
            <CronSettings key={projectId} projectId={projectId} />
          ) : (
            <FeishuSettings projectId={projectId} />
          )}
        </div>
      </PageFrame>
    );
  return (
    <InfoHubLiveProvider
      projectId={projectId}
      query={SETTINGS_LIVE_QUERY}
      refresh={(input, signal) => unwrapRefreshResult(refreshInfoHubFn({ data: input, signal }))}
    >
      <ProjectSettingsView />
    </InfoHubLiveProvider>
  );
}

/** 本页一直在用的 Hub 视角是 Machines：租约占用是这里唯一会自己变的 Hub 事实。 */
const SETTINGS_LIVE_QUERY = { view: "project", section: "machines", limit: 25 } as const;

/** 执行列表只读自己这一节，所以刷新间隔按这一节的需求定，不牵动页面其余事实。 */
const EXECUTIONS_REFRESH_MS = 5000;

function ProjectSettingsView() {
  const { project, profile, repo, infoHub, machines, executions, environments } =
    Route.useLoaderData();
  const live = useInfoHubLive();
  const liveHub = infoHub.ok
    ? { ...infoHub, data: mergeProjectMachines(infoHub.data, live?.view ?? null) }
    : infoHub;
  const [selectedMachine, setSelectedMachine] = useState("");
  const { projectId } = Route.useParams();
  const relationState = useMachineRelations({ projectId, revision: live?.view?.revision ?? null });
  // 执行列表的活性来源就是下面这一条读取；loader 那一份只负责首屏，其余事实不再跟着它重跑。
  const [freshExecutions, setFreshExecutions] = useState<{
    projectId: string;
    rows: ExecutionView[];
  } | null>(null);
  useEffect(() => {
    let reading = false;
    let stopped = false;
    const read = async () => {
      if (reading || document.visibilityState !== "visible") return;
      reading = true;
      try {
        const result = await listProjectExecutionsFn({ data: { projectId, limit: 50 } });
        if (!stopped && result.ok) setFreshExecutions({ projectId, rows: result.data });
      } catch {
        // 读取失败保留最近一次成功列表：连接状态由 executionWiring 呈现，不另造一条错误文案。
      } finally {
        reading = false;
      }
    };
    const timer = window.setInterval(() => void read(), EXECUTIONS_REFRESH_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [projectId]);
  // 换 Project 时上一页的列表立刻作废：只认同一个 Project 读到的事实。
  const freshRows = freshExecutions?.projectId === projectId ? freshExecutions.rows : null;
  const executionRows = freshRows ?? (executions.ok ? executions.data : []);
  // loader 失败且还没成功刷新过时才是「未知」：拿到新鲜列表后它就是已知事实。
  const knownExecutions = executions.ok || freshRows !== null ? executionRows : null;
  // 读取日志、取消与连接状态都接真实服务端入口。
  const executionWiring = useExecutionWiring({
    projectId,
    executions: executionRows,
    listError: executions.ok ? null : executions.error,
  });
  const router = useRouter();
  const invalidate = () => void router.invalidate();

  return (
    <PageFrame
      title="Project settings"
      description="管理当前 Project 的基本信息与协作配置，查看 Chat 使用的仓库来源。"
      back={
        <PageBackLink to="/projects/$projectId/chats" params={{ projectId }}>
          <Icon as={ArrowLeft} />
          返回 Chats
        </PageBackLink>
      }
      testId="project-settings-page"
    >
      <SettingsTabs projectId={projectId} tab="general" />
      {!project.ok && <ResultError error={project.error} testId="settings-project-error" />}
      {project.ok && (
        <>
          <ProjectBasicInfoForm
            key={project.data.id}
            project={project.data}
            submit={(draft) =>
              updateProjectFn({
                data: {
                  projectId,
                  name: draft.name,
                  description: draft.description ? draft.description : null,
                  kind: draft.kind,
                  agentPrompt: draft.agentPrompt ? draft.agentPrompt : null,
                },
              })
            }
            onSaved={invalidate}
          />
          <InfoHubPollingStatus />
          <SettingsSection
            title="基本事实"
            description="Project 的身份与本次查询的诊断标识；排查问题时可以引用 requestId。"
          >
            <ProjectFacts project={project.data} requestId={project.requestId} />
          </SettingsSection>
          {!profile.ok && <ResultError error={profile.error} testId="settings-error" />}
          {profile.ok && (
            <>
              <ProjectConfigForm
                key={`profile-${profile.data.projectId}`}
                profile={profile.data}
                preview={(draft) =>
                  previewProjectSourceFn({
                    data: {
                      projectId,
                      source: draft.source,
                      environmentKind: draft.environmentKind,
                    },
                  })
                }
                submit={(draft, selection) =>
                  updateProjectProfileFn({
                    data: {
                      projectId,
                      source: selection?.value,
                      initializeGit: selection?.initializeGit,
                      defaultBranch: draft.defaultBranch,
                      environmentKind: draft.environmentKind,
                      containerImage: draft.containerImage.trim() || null,
                    },
                  })
                }
                onSaved={invalidate}
              />
              {environments.ok ? (
                <ProjectEnvironmentsSection
                  projectId={projectId}
                  environments={environments.data}
                />
              ) : (
                <ResultError error={environments.error} testId="settings-environments-error" />
              )}
              {repo.ok ? (
                <ProjectRepoPanel
                  key={`repo-${projectId}`}
                  state={repo.data}
                  prepare={() => prepareProjectRepoFn({ data: { projectId } })}
                  onRefresh={invalidate}
                />
              ) : (
                <ResultError error={repo.error} testId="settings-repo-error" />
              )}
            </>
          )}
          {/* Machine 绑定、成员关系与租约只服务于 remote_machine 环境。 */}
          {profile.ok && profile.data.environmentKind === "remote_machine" && (
            <>
              <SettingsSection
                title="Machines"
                description="选择本账号的 Machine，在当前 Project 中加入或编辑说明。工作路径由 Machine root 与 Project ID 派生。"
              >
                <div className="mb-4 flex flex-wrap items-end gap-3">
                  <label className="flex flex-col gap-2 text-xs">
                    Machine
                    <select
                      data-testid="project-machine-select"
                      value={selectedMachine}
                      onChange={(event) => setSelectedMachine(event.target.value)}
                      className="h-9 rounded-control border border-input bg-background px-3"
                    >
                      <option value="">选择 Machine</option>
                      {machines.ok &&
                        machines.data
                          .filter((m) => {
                            if (relationState.lastSuccessAt === null) return true;
                            const relation = relationState.relations.find(
                              (item) =>
                                item.machineId === m.machine.id && item.projectId === projectId,
                            );
                            // 从未加入过的 Machine 仍可用于新增；detaching/removed 不再出现在
                            // 新增使用选择器里，重新加入走已移出记录中的显式入口。
                            return !relation || relation.membership?.state === "active";
                          })
                          .map((m) => (
                            <option key={m.machine.id} value={m.machine.id}>
                              {m.machine.name}
                            </option>
                          ))}
                    </select>
                  </label>
                  <Link to="/machines" className="text-xs underline">
                    管理 Machines
                  </Link>
                  <button type="button" onClick={invalidate} className="text-xs underline">
                    刷新 Machine 事实
                  </button>
                </div>
                {selectedMachine && machines.ok && (
                  <div className="mb-6">
                    <MachineBindingForm
                      key={`${selectedMachine}:${projectId}`}
                      machineId={selectedMachine}
                      project={project.data}
                      binding={
                        machines.data
                          .find((item) => item.machine.id === selectedMachine)
                          ?.bindings.find((item) => item.intent.projectId === projectId) ?? null
                      }
                      submit={(input) => saveProjectMachineBindingFn({ data: input })}
                      onSaved={invalidate}
                    />
                  </div>
                )}
                {!machines.ok && <ResultError error={machines.error} />}
                {liveHub.ok && (
                  <MembershipSections
                    scope="project"
                    projectId={projectId}
                    projectNames={{ [projectId]: project.data.name }}
                    relations={relationState.relations}
                    // 关系、绑定与工作目录是 MachineDetail 的事实，摘要投影不能顶替。
                    machines={machines.ok ? machines.data : []}
                    leases={liveHub.data.leases.items}
                    holderNames={holderNames(liveHub.data)}
                    executions={knownExecutions}
                    loading={relationState.loading}
                    error={relationState.error}
                    lastSuccessAt={relationState.lastSuccessAt}
                    onChanged={() => {
                      relationState.refresh();
                      invalidate();
                    }}
                    showLeaseOverview
                    testId="info-hub-project-machines"
                  />
                )}
              </SettingsSection>
              <SettingsSection title="远端操作" description="本 Project 的最近操作与执行结果。">
                {executions.ok ? (
                  <RemoteExecutionList
                    executions={executionRows}
                    machines={machines.ok ? machines.data : []}
                    holderNames={liveHub.ok ? holderNames(liveHub.data) : {}}
                    leases={liveHub.ok ? liveHub.data.leases.items : []}
                    logReader={executionWiring.logReader}
                    canceller={executionWiring.canceller}
                    connection={executionWiring.connection}
                    cancellations={executionWiring.cancellations}
                    onCancelled={executionWiring.onCancelled}
                    testId="settings-executions"
                  />
                ) : (
                  <ResultError error={executions.error} />
                )}
              </SettingsSection>
            </>
          )}
          <SettingsSection title="关联信息" description="成员分身、活动与最近 run。">
            <details data-testid="settings-info-hub" className="group">
              <summary
                data-testid="project-info-hub-toggle"
                className="flex cursor-pointer list-none items-center gap-1.5 text-xs text-foreground underline decoration-input underline-offset-3 hover:decoration-foreground"
              >
                <Icon
                  as={ChevronRight}
                  size={12}
                  className="transition-transform group-open:rotate-90"
                />
                展开 Project 的关联信息
              </summary>
              <div className="mt-4 flex flex-col gap-3">
                {liveHub.ok ? (
                  <>
                    <ProjectAgentsPanel
                      projectId={projectId}
                      view={liveHub.data.agents}
                      loadAgentView={(agentProfileId) =>
                        getAgentInfoHubFn({ data: { projectId, agentProfileId } })
                      }
                    />
                    <section
                      aria-label="Project Tasks"
                      className="space-y-3 border-t border-border pt-4"
                    >
                      <h3 className="text-xs font-medium">Tasks</h3>
                      <p className="text-xs text-muted-foreground">
                        待分配 {liveHub.data.tasks.counts.proposed} · 已分配{" "}
                        {liveHub.data.tasks.counts.assigned} · 已完成{" "}
                        {liveHub.data.tasks.counts.finished} · 已取消{" "}
                        {liveHub.data.tasks.counts.canceled}
                      </p>
                      <TaskAssociations projectId={projectId} items={liveHub.data.tasks.items} />
                    </section>
                  </>
                ) : (
                  <ResultError error={liveHub.error} testId="info-hub-error" />
                )}
              </div>
            </details>
          </SettingsSection>
        </>
      )}
    </PageFrame>
  );
}
