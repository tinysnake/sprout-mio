import { createFileRoute, useRouter } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import {
  agentDetailBackTarget,
  agentDetailSearchSchema,
} from "../../components/agent/agent-detail-search";
import { AgentEditForm } from "../../components/agent/agent-edit-form";
import { PageBackLink } from "../../components/layout/page-back";
import { PageFrame } from "../../components/layout/page-frame";
import { ResultError } from "../../components/project/result-error";
import { Facts, SettingsSection } from "../../components/project/settings-section";
import { Icon } from "../../components/ui/icon";
import { getAgentProfileFn } from "../../server/functions/agent";
import { listAgentModelsFn } from "../../server/functions/agent-model";
import {
  headTitle,
  pageTitle,
  projectNameById,
  routeLoaderData,
  routeSearchString,
} from "../../lib/page-title";

export const Route = createFileRoute("/_authed/agents/$agentProfileId")({
  validateSearch: agentDetailSearchSchema,
  loader: async ({ params }) => {
    const [profile, models] = await Promise.all([
      getAgentProfileFn({ data: { agentProfileId: params.agentProfileId } }),
      listAgentModelsFn({ data: {} }),
    ]);
    return { profile, models };
  },
  head: ({ matches }) => {
    const loaderData = routeLoaderData<{
      profile: { ok: true; data: { name: string } } | { ok: false };
    }>(matches, "/_authed/agents/$agentProfileId");
    if (!loaderData?.profile.ok) return headTitle("Agent profile");
    const projectName = projectNameById(
      matches,
      routeSearchString(matches, "/_authed/agents/$agentProfileId", "fromProjectId"),
    );
    return headTitle(pageTitle(loaderData.profile.data.name, projectName));
  },
  component: AgentDetailPage,
});

/**
 * 返回入口跟随 URL 里的来源：从 chat inspector 进入时回到原 chat（保留 chatId，
 * 并重新展开 inspector），没有来源时退回 Agents 列表。
 */
function AgentBackLink(search: Parameters<typeof agentDetailBackTarget>[0]) {
  const target = agentDetailBackTarget(search);
  if (target.kind === "chat")
    return (
      <PageBackLink
        to="/projects/$projectId/chats/$chatId"
        params={{ projectId: target.projectId, chatId: target.chatId }}
        search={{ info: 1 }}
        data-testid="agent-detail-back-to-chat"
      >
        <Icon as={ArrowLeft} />
        返回对话
      </PageBackLink>
    );
  return (
    <PageBackLink to="/agents" data-testid="agent-detail-back-to-agents">
      <Icon as={ArrowLeft} />
      返回 Agents
    </PageBackLink>
  );
}

/** 详情页深链直接刷新时由 loader 重新取数，URL 与 profile id 永远一致。 */
function AgentDetailPage() {
  const { profile: result, models } = Route.useLoaderData();
  const router = useRouter();
  const search = Route.useSearch();

  if (!result.ok)
    return (
      <PageFrame
        title="Agent profile 不存在"
        description="请返回列表选择已有 profile。"
        back={<AgentBackLink {...search} />}
        testId="agent-detail-page"
      >
        <ResultError error={result.error} testId="agent-error" />
      </PageFrame>
    );

  const profile = result.data;
  return (
    <PageFrame
      title={<span data-testid="agent-detail-name">{profile.name}</span>}
      description={
        <>
          <span data-testid="agent-detail-job-title">{profile.jobTitle || "未设置职位"}</span>
          {" · Agent profile"}
        </>
      }
      back={<AgentBackLink {...search} />}
      testId="agent-detail-page"
    >
      <SettingsSection
        title="Profile 信息"
        description="profile 的身份与宿主的 harness；修改人设不会重建分身，也不会改写历史对话。"
      >
        <Facts
          items={[
            {
              label: "Profile ID",
              testId: "agent-detail-id",
              value: <code className="font-mono text-[0.6875rem]">{profile.id}</code>,
            },
            { label: "harness", testId: "agent-detail-harness", value: profile.harness },
            {
              label: "创建时间",
              testId: "agent-detail-created-at",
              value: (
                <time
                  dateTime={profile.createdAt}
                  title={profile.createdAt}
                  suppressHydrationWarning
                >
                  {new Date(profile.createdAt).toLocaleString("zh-CN", { hour12: false })}
                </time>
              ),
            },
            {
              label: "最近修改",
              testId: "agent-detail-updated-at",
              value: (
                <time
                  dateTime={profile.updatedAt}
                  title={profile.updatedAt}
                  suppressHydrationWarning
                >
                  {new Date(profile.updatedAt).toLocaleString("zh-CN", { hour12: false })}
                </time>
              ),
            },
          ]}
        />
      </SettingsSection>
      <AgentEditForm
        profile={profile}
        initialCatalog={models}
        onSaved={() => void router.invalidate()}
      />
    </PageFrame>
  );
}
