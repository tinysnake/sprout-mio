import { createFileRoute, useCanGoBack, useNavigate } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { useEffect } from "react";
import { z } from "zod";
import { ID_PREFIXES, newId } from "../../contracts/ids";
import { ok } from "../../contracts/result";
import { PageBackButton } from "../../components/layout/page-back";
import { PageFrame } from "../../components/layout/page-frame";
import { MachineLeasePanel } from "../../components/machine/machine-lease";
import {
  agentNames,
  chatKinds,
  chatNames,
  holderNames,
} from "../../components/machine/project-lease-actions";
import { useMachineEnrollment } from "../../components/machine/machine-enrollment-context";
import { useMachineActivity } from "../../components/machine/use-machine-activity";
import { useMachineRefresh } from "../../components/machine/use-machine-refresh";
import { useExecutionWiring } from "../../lib/execution-wiring";
import { ResultError } from "../../components/project/result-error";
import { Button } from "../../components/ui/button";
import { Icon } from "../../components/ui/icon";
import { getMachineFn, renewMachineEnrollmentFn } from "../../server/functions/machine";
import { getProjectInfoHubFn } from "../../server/functions/info-hub";
import { listProjectExecutionsFn } from "../../server/functions/remote";
import { listProjectsFn } from "../../server/functions/project";
import {
  headTitle,
  pageTitle,
  projectNameById,
  routeLoaderData,
  routeSearchString,
} from "../../lib/page-title";

export const Route = createFileRoute("/_authed/machines/$machineId/lease")({
  validateSearch: z.object({ projectId: z.string().min(1).optional() }),
  loaderDeps: ({ search }) => ({ projectId: search.projectId }),
  loader: async ({ params, deps }) => {
    if (!deps.projectId) return null;
    const [detail, info, projects] = await Promise.all([
      getMachineFn({ data: { machineId: params.machineId, projectId: deps.projectId } }),
      getProjectInfoHubFn({ data: { projectId: deps.projectId } }),
      listProjectsFn(),
    ]);
    // 执行事实受 Project × Machine 的范围约束：Machine 不属于这个 Project 时，服务端会按
    // 范围规则拒绝列表请求，页面不该因此显示一个原始错误码。范围以租约事实为准。
    const inScope =
      info.ok && info.data.leases.items.some((item) => item.machineId === params.machineId);
    const executions = inScope
      ? await listProjectExecutionsFn({
          data: { projectId: deps.projectId, machineId: params.machineId },
        })
      : ok([], newId(ID_PREFIXES.request));
    return { detail, info, executions, projects };
  },
  head: ({ matches }) => {
    const loaderData = routeLoaderData<{
      detail: { ok: true; data: { machine: { name: string } } } | { ok: false };
    } | null>(matches, "/_authed/machines/$machineId/lease");
    const projectName = projectNameById(
      matches,
      routeSearchString(matches, "/_authed/machines/$machineId/lease", "projectId"),
    );
    const machineName = loaderData?.detail.ok ? loaderData.detail.data.machine.name : "Machine";
    return headTitle(pageTitle(machineName, projectName));
  },
  component: MachineLeasePage,
});

function MachineLeasePage() {
  const data = Route.useLoaderData();
  const { machineId } = Route.useParams();
  const { projectId } = Route.useSearch();
  const navigate = useNavigate();
  const canGoBack = useCanGoBack();
  // 租约页的事实也走同一条 revision：机器状态、租约、执行、fencing 收据都在里面。
  const activity = useMachineActivity({ machineId, ...(projectId ? { projectId } : {}) });
  const router = useMachineRefresh({ revision: activity.revision });
  const { enrollment, setEnrollment } = useMachineEnrollment();
  // 执行列表在 loader 里已经查过；日志读取、取消与连接事实都接到真实服务端入口，
  // 不在页面里另造在线状态或取消结果。
  const executionsResult = data?.executions ?? null;
  const executions = executionsResult?.ok ? executionsResult.data : [];
  const executionsError = executionsResult && !executionsResult.ok ? executionsResult.error : null;
  const executionWiring = useExecutionWiring({
    projectId: projectId ?? "",
    executions,
    listError: executionsError,
  });
  // 从长页面（如 Project settings 底部）点进来时，滚动容器会沿用上一页的位置，
  // 导致租约页直接停在底部。进入本页时把页面滚动回顶部；返回时不干涉历史恢复。
  useEffect(() => {
    const scroller = document.querySelector<HTMLElement>('[data-testid="machine-lease-page"]');
    if (scroller) scroller.scrollTop = 0;
    if (typeof window !== "undefined") window.scrollTo({ top: 0 });
  }, [machineId, projectId]);
  // 租约页有多条入口路径（Machines 列表、Machine 详情、Project settings），
  // 返回必须沿真实历史回去，不能硬编码某一个来源；只有直接打开（无历史）才用 fallback。
  const back = (
    <PageBackButton
      testId="machine-detail-back"
      onClick={() => {
        if (canGoBack) {
          router.history.back();
        } else {
          void navigate({
            to: projectId ? "/projects/$projectId/settings" : "/machines/$machineId",
            params: projectId ? { projectId } : { machineId },
          });
        }
      }}
    >
      <Icon as={ArrowLeft} />
      返回上一页
    </PageBackButton>
  );
  if (!data || !projectId)
    return (
      <PageFrame
        title="租约需要 Project 上下文"
        back={back}
        testId="machine-lease-context-required"
      >
        <p className="text-sm text-muted-foreground">
          租约以 Project × Machine 为单位。请从 Project settings 的 Machines 入口打开租约。
        </p>
      </PageFrame>
    );
  if (!data.detail.ok)
    return (
      <PageFrame title="Machine 不可用" back={back}>
        <ResultError error={data.detail.error} />
      </PageFrame>
    );
  if (!data.info.ok)
    return (
      <PageFrame title="Project 租约不可用" back={back}>
        <ResultError error={data.info.error} />
      </PageFrame>
    );
  const detail = data.detail.data;
  const project = data.projects.ok
    ? data.projects.data.find((item) => item.id === projectId)
    : undefined;
  return (
    <MachineLeasePanel
      detail={detail}
      project={{ id: projectId, name: project?.name ?? projectId }}
      back={back}
      leaseInfo={data.info.data}
      leases={data.info.data.leases.items}
      holderNames={holderNames(data.info.data)}
      escrowNames={{
        chats: chatNames(data.info.data),
        chatKinds: chatKinds(data.info.data),
        agents: agentNames(data.info.data),
      }}
      executions={executions}
      executionError={executionsError ?? undefined}
      logReader={executionWiring.logReader}
      canceller={executionWiring.canceller}
      connection={executionWiring.connection}
      cancellations={executionWiring.cancellations}
      revision={activity.revision}
      onCancelled={executionWiring.onCancelled}
      enrollment={enrollment?.detail.machine.id === machineId ? enrollment : null}
      installOrigin={typeof window === "undefined" ? undefined : window.location.origin}
      onRenewEnrollment={(id) => renewMachineEnrollmentFn({ data: { machineId: id } })}
      onEnrollmentCreated={setEnrollment}
      onEnrollmentRevoked={(id) => {
        if (enrollment?.detail.machine.id === id) setEnrollment(null);
      }}
      actions={
        <Button
          variant="outline"
          data-testid="machine-refresh"
          onClick={() => void router.invalidate()}
        >
          刷新租约与操作
        </Button>
      }
    />
  );
}
