import { z } from "zod";
import { ID_PREFIXES, newId } from "../contracts/ids";
import { leaseViewSchema } from "../contracts/lease";
import type { LeaseView } from "../contracts/lease";
import { clampLeaseWaitMs } from "../contracts/lease-timeout";
import type { LeaseWaitFailure } from "../contracts/lease-timeout";
import {
  executionCancellationViewSchema,
  executionLogReadViewSchema,
  executionViewSchema,
  type ExecutionView,
  holderExecutionListViewSchema,
  isTerminalExecutionState,
  remoteAgentRequestSchema,
  remoteToolInputSchemas,
} from "../contracts/remote";
import type { RemoteAgentRequest } from "../contracts/remote";
import { RETROSPECT_TOOL_DESCRIPTION } from "../contracts/retrospect";
import { waitForLease } from "../domain/lease-wait";
import { waitForExecution } from "../domain/execution-wait";
import {
  clampExecutionBlockMs,
  clampExecutionWaitMs,
  EXECUTION_BLOCK_DEFAULT_MS,
  EXECUTION_WAIT_DEFAULT_MS,
  EXECUTION_WAIT_MAX_MS,
} from "../contracts/tool-wait";
import type { RemoteToolClient, RemoteToolResponse } from "./remote-client";
import { objectToolParameters } from "./tool-parameters";
import type { SproutExtensionAPI, SproutToolResult } from "./types";

export const INFO_HUB_TOOL_DESCRIPTION =
  "Read bounded Project/Chat/Agent/Machine facts in this run’s Project. view is required. Required fields depend on view: view=project requires section (agents|chats|tasks|machines), no object id; view=chat requires chatId and section (summary|members|runs|tasks|machines); view=agent requires agentProfileId and section (summary|runs|instances|machines); view=machine requires machineId and no section. Do not pass an id field that belongs to another view. project/chat/agent views accept optional limit (1–100, default 25) and cursor; machine accepts neither. If an object id is unknown, query view=project with section=agents/chats/machines first. Page with sections and nextCursor; on info_hub_cursor_stale refresh from page one. Status and held leases are facts, never execution grants. This tool can’t read Chat/Task bodies, capture turn context, or deliver hints. Execution identity comes only from the live process grant.";

/** 取消工具只暴露意图与当前代次：Project 由宿主注入，身份不可由参数冒充。 */
const cancelToolInputSchema = remoteToolInputSchemas.sprout_remote_execution_cancel;
const logReadToolInputSchema = remoteToolInputSchemas.sprout_remote_execution_log;

type ToolName = keyof typeof remoteToolInputSchemas;

const descriptions: Record<ToolName, string> = {
  sprout_retrospect: RETROSPECT_TOOL_DESCRIPTION,
  sprout_collab_create:
    "与目标 Agent（DM 入口）或 Crew（当前 Lead 入口）发起一段两端协作。target 为 {kind:'agent',agentProfileId} 或 {kind:'crew',chatId}。默认只记录消息，显式 wake=true 才唤醒目标；接收方的回复会回到本入口的当前负责人。不能与自己协作。",
  sprout_collab_send:
    "在当前 Agent 协作会话里回复另一方；必须给出 collabChatId（即你当前运行的协作会话）与消息正文。默认只记录，显式 wake=true 才唤醒对方。权限与身份由服务端 run 上下文确定。",
  sprout_resource_request:
    "提交绑定原 run 的 Crew 工作空间需求，等 lead 批准；environmentId 省略时按 Project 当前环境类型新建工作空间，给已有句柄时重新打开该工作空间；目录范围校验≠文件系统沙箱。先读 sprout_info_hub 当前 Crew 上下文；crewChatId=所属 Crew 对话 ID，非委派子对话 ID；crewEpoch=当前 Crew epoch。",
  sprout_resource_list:
    "列出当前 Project 内全部工作空间句柄、类型、租约与资源状态，用于发现并重新打开已释放保留的工作空间；不申请租约、不创建资源、不改变任何状态。",
  sprout_resource_approve: "当前 Crew lead 按 epoch/revision 批准请求内的工作空间与操作范围。",
  sprout_resource_revoke: "当前 Crew lead 撤销请求并冻结新写；写入排空后归还，工作空间数据保留。",
  sprout_resource_release: "原 worker/lead run 提交资源归还意图；排空前保持占槽。",
  sprout_resource_takeover:
    "当前 Crew lead 在不经原 worker 同意的情况下把工作空间资源改派给自己或另一名同 Crew 运行中的 worker。旧授权先冻结，待旧执行排空后新目标才获得授权；重复调用按 clientRequestId 去重。",
  sprout_lease_acquire:
    "申请当前 Project 内工作空间的租约。worktree / container 省略 environmentId 或给未知句柄会新建一个工作空间，沿用已有工作空间的 environmentId 会重新打开它；localmachine 每个 Project 只有一个由 Project id 决定的固定句柄，省略或给出它的句柄都申请同一个本机工作空间，给其他未知句柄会冲突；已知工作空间句柄仍按其创建时的类型打开。expectedGeneration 省略时按当前代次。空闲分身也可持有。",
  sprout_lease_list:
    "列出当前 Project 内全部工作空间：environmentId 句柄、kind、租约状态与持有者、资源状态、changedAt，以及 retained 的 worktree/container 的 cleanliness（clean/dirty/unknown 与 reason）。用来找到之前 Agent 留下的工作空间并用同一 environmentId 再次 acquire。不申请租约、不创建资源。",
  sprout_lease_destroy:
    "销毁一个空闲且已保留（retained）的 worktree/container 工作空间，必须在 Human 通过审批卡片明确确认后调用。必给 environmentId、requestId 与 confirm=true；lease 非 free、资源非 retained 或类型不支持会被拒绝。worktree 只删检出并保留分支；container 删除容器与卷。不可撤销。",
  sprout_lease_release:
    "释放显式指定的远端 Machine 租约。必给 environmentId 与当前 expectedGeneration；pending=旧操作仍在排空。不终止进程/不删文件。",
  sprout_lease_handoff:
    "把显式指定的远端 Machine 租约交接给同 Project/Chat 的 targetInstanceId。必给 environmentId 与当前 expectedGeneration；pending=未完成。不终止进程/不删文件。",
  sprout_lease_grant:
    "把当前 Crew 持有的显式 Machine 租约授予同 Crew 内运行中的 targetInstanceId。lead 必须是当前持有者；授予同样 fencing，旧执行排空后生效，worker 成为新代次持有者。不终止进程/不删文件。",
  sprout_lease_revoke_grant:
    "撤销本 Crew 授出的显式 Machine 租约，收回给 lead。原授予者或当前 Crew lead 可撤销；须 environmentId+当前 expectedGeneration，并等旧执行排空。worker 离线保持 fencing，需 Human 强制收回，绝不假装已排空。",
  sprout_lease_escrow:
    "把自持的显式 Machine 租约挂靠到当前 Project 的 Crew（chatId），可加 targetAgentProfileId 限定内的 Agent；须 environmentId+当前 expectedGeneration。挂靠后自己立即失去操作权、代次+1（旧代次操作被拒 lease_stale_generation，刷新仍 lease_not_holder），仅目标 Crew 内分身领取才改变持有者。不能挂靠到 DM。不终止进程/不删文件。",
  sprout_lease_claim:
    "领取一条挂靠中的显式 Machine 租约，须 environmentId、当前 expectedGeneration、escrowId。仅对挂靠目标 Crew 内分身有效（限定 Agent 时必须就是它），先到先得。成功后成为新持有者、代次+1；不能领取已领取/已撤销的挂靠。",
  sprout_lease_escrow_cancel:
    "撤销自己发起、尚未被领取的挂靠，须 environmentId、当前 expectedGeneration、escrowId。操作权回到发起者、代次+1；已领取/已收回的挂靠不能再撤销。不终止进程/不删文件。",
  sprout_lease_get:
    "查询当前 Project 内显式指定的远端 Machine 租约及可选 mutationId 的交接/释放进度。environmentId 必填。不选择默认 Machine。",
  sprout_lease_wait:
    "阻塞等待显式指定的远端 Machine 租约变可用：environmentId 必填；waitMs=愿意等多久（建议 300000，上限 3600000）。等待只反复读租约：不抢占/不释放/不通知持有者，对其完全不可见。ok=已可继续；到点返回 failed+reason=timed_out；同一身份并发等待返回 reason=identity_busy。",
  sprout_remote_shell:
    "在显式指定的工作空间执行 shell，绝非宿主 shell。environmentId+当前租约 authorizationGeneration 必填；cwd 默认是当前工作空间的根目录，省略 cwd 时使用该默认值；路径在 remote_machine 是绝对路径，在其余工作空间是根目录相对路径；以工作空间边界执行，cwd 不是安全边界。默认阻塞 30 秒等终态，blockMs≤900000，0=立即返回；预算用完返回 outcome=pending+executionId，命令未被取消，绝不重跑，继续等用 sprout_remote_execution_wait。",
  sprout_remote_file_read:
    "读取显式指定的工作空间文件，绝非宿主文件。environmentId+当前租约 authorizationGeneration+maxBytes 必填；路径规则同工作空间执行。默认阻塞 30 秒等终态，blockMs≤900000，0=立即返回；预算用完返回 outcome=pending+executionId，读取未被取消，绝不重跑，继续等用 sprout_remote_execution_wait。",
  sprout_remote_file_write:
    "写入显式指定的工作空间文件，绝非宿主文件。environmentId+当前租约 authorizationGeneration 必填；路径规则同工作空间执行；mode=overwrite/append。默认阻塞 30 秒等终态，blockMs≤900000，0=立即返回；预算用完返回 outcome=pending+executionId，写入未被取消，绝不重跑，继续等用 sprout_remote_execution_wait。",
  sprout_remote_process_list:
    "列出显式指定的工作空间上的进程，绝非宿主进程。environmentId+当前租约 authorizationGeneration 必填；limit 限制返回条数。默认阻塞 30 秒等终态，blockMs≤900000，0=立即返回；预算用完返回 outcome=pending+executionId，命令未被取消，绝不重跑，继续等用 sprout_remote_execution_wait。",
  sprout_remote_process_signal:
    "向显式指定的工作空间上的 pid 发 TERM/INT/KILL，绝非宿主进程。environmentId+当前租约 authorizationGeneration 必填；租约释放/交接不会自动调用。默认阻塞 30 秒等终态，blockMs≤900000，0=立即返回；预算用完返回 outcome=pending+executionId，信号未被撤销，绝不重发，继续等用 sprout_remote_execution_wait。",
  sprout_remote_execution_wait: `对已存在的执行续等：environmentId+executionId 必填。默认续等 ${EXECUTION_WAIT_DEFAULT_MS / 60_000} 分钟，最多 ${EXECUTION_WAIT_MAX_MS / 60_000} 分钟，blockMs=愿意等多久，不足 1 秒按 1 秒算；data=最后一次读到的 ExecutionView。timed_out 分两种：带 requestedMs+waitedMs 的是自己等待预算到点、执行可能仍在跑、未被取消，不要据此重试有副作用的操作；只带 requestId 的是 execution 自身以 timed_out 终态结束。等待期间可用取消中断。`,
  sprout_remote_execution_get:
    "查询显式指定的远端 Machine 上一次 executionId 的当前快照，立刻读一次，不等待。environmentId 必填。queued/dispatched/running/draining≠执行成功；unknown≠没有执行，勿自动重试有副作用的操作。要继续等用 sprout_remote_execution_wait。",
  sprout_remote_execution_list:
    "列出当前 holder 可接续读取的远端执行，按 createdAt/id 倒序分页；environmentId 必填，limit 默认 20/最多 100，before 用原样 nextCursor。authority=holder 是本分身在当前代次发起；inherited 是继承历史执行，不能声称是自己刚执行的。取消必须用 currentAuthorizationGeneration。",
  sprout_remote_execution_cancel:
    "显式取消显式指定的远端 Machine 上一次执行，绝非宿主进程。environmentId、executionId、当前租约 authorizationGeneration 必填；authorizationGeneration 必须取 execution_get/list 的 currentAuthorizationGeneration，不得取原始值。policy=term_then_kill/kill，termWaitMs≤10000。delivered 只说明 Worker 收到意图，不表示进程已停；failed/unknown/停在 requested 都不得当作已停止，仍需 execution_get 确认。取消不释放租约/不删文件。",
  sprout_remote_execution_log:
    "按游标增量读取显式指定的远端 Machine 上一次执行的日志，绝非宿主文件。environmentId 必填；cursor={executionId,nextSequence} 或 null 从起点读；别的执行的游标会被 execution_log_cursor_stale 拒绝；limitBytes≤65536。frames 空=该范围无帧。gapRanges 非空或 logState=gap/truncated 表示日志不完整，必须当作不完整展示；logState=none 才是确知无输出；workerOnline=false 时未收到部分仍是 unknown。",
};

/** 五个「创建 execution」的工具：提交成功后默认阻塞等终态。 */
const EXECUTION_CREATE_TOOLS = new Set<ToolName>([
  "sprout_remote_shell",
  "sprout_remote_file_read",
  "sprout_remote_file_write",
  "sprout_remote_process_list",
  "sprout_remote_process_signal",
]);

interface BuiltRequest {
  request: RemoteAgentRequest;
  /** 工具面 `blockMs`，只用于本地等待，绝不进入线协议。 */
  blockMs?: number;
  environmentId?: string;
}

function buildRequest(name: ToolName, parameters: unknown, projectId: string): BuiltRequest {
  let call: unknown;
  let blockMs: number | undefined;
  let environmentId: string | undefined;
  if (name === "sprout_retrospect") {
    const input = remoteToolInputSchemas.sprout_retrospect.parse(parameters) as Record<
      string,
      unknown
    >;
    call = { type: "retrospect", input: { ...input, projectId } };
  } else if (name === "sprout_remote_execution_cancel") {
    const input = cancelToolInputSchema.parse(parameters) as Record<string, unknown>;
    if (typeof input.environmentId === "string") environmentId = input.environmentId;
    call = {
      type: "execution_cancel",
      input: { ...input, projectId, requestId: newId(ID_PREFIXES.request) },
    };
  } else if (name === "sprout_remote_execution_log") {
    const input = logReadToolInputSchema.parse(parameters) as Record<string, unknown>;
    if (typeof input.environmentId === "string") environmentId = input.environmentId;
    call = { type: "execution_log_read", input: { ...input, projectId } };
  } else if (name === "sprout_collab_create" || name === "sprout_collab_send") {
    const parsed = remoteToolInputSchemas[name].parse(parameters) as Record<string, unknown>;
    call = {
      type: "collab_mutate",
      input: {
        projectId,
        action: name === "sprout_collab_create" ? "create" : "send",
        ...parsed,
      },
    };
  } else {
    const parsed = remoteToolInputSchemas[name as keyof typeof remoteToolInputSchemas].parse(
      parameters,
    ) as Record<string, unknown>;
    // blockMs 是工具面的等待预算，不是线协议字段；去掉它，operation 里不得出现。
    const { blockMs: requestedBlockMs, ...input } = parsed;
    if (typeof requestedBlockMs === "number") blockMs = requestedBlockMs;
    if (typeof input.environmentId === "string") environmentId = input.environmentId;
    if (name.startsWith("sprout_resource_")) {
      call = {
        type: "crew_resource",
        input: { projectId, command: { op: name.slice("sprout_resource_".length), input } },
      };
    } else if (name === "sprout_lease_get") {
      call = { type: "lease_get", input: { ...input, projectId } };
    } else if (name === "sprout_lease_list") {
      call = { type: "lease_list", input: { projectId } };
    } else if (name === "sprout_remote_execution_get") {
      call = { type: "execution_get", input: { ...input, projectId } };
    } else if (name === "sprout_remote_execution_list") {
      call = { type: "execution_list", input: { ...input, projectId } };
    } else if (name.startsWith("sprout_lease_")) {
      call = {
        type: "lease_mutate",
        input: {
          ...input,
          projectId,
          requestId: newId(ID_PREFIXES.request),
          action: name.slice("sprout_lease_".length),
        },
      };
    } else if ("authorizationGeneration" in input) {
      const { environmentId: target, authorizationGeneration, ...operation } = input;
      call = {
        type: "execution_submit",
        input: {
          projectId,
          environmentId: target,
          requestId: newId(ID_PREFIXES.request),
          authorizationGeneration,
          operation: { kind: name.slice("sprout_remote_".length), ...operation },
        },
      };
    } else {
      throw new Error("无效远端工具");
    }
  }
  return {
    request: remoteAgentRequestSchema.parse({ version: 2, call }),
    blockMs,
    environmentId,
  };
}

/** 取消的可见状态到工具展示文案：只有 `exited_observed` 才是已停。 */
function cancellationDetail(view: z.infer<typeof executionCancellationViewSchema>) {
  const stopped = view.state === "exited_observed";
  const note = stopped
    ? "取消后已观测到进程退出。"
    : view.state === "already_exited"
      ? "命令在取消送达前已自然退出；原执行结果不被改写。"
      : view.state === "delivered"
        ? "取消意图已送达 Worker，但不表示进程已停；用 execution_get 确认是否退出。"
        : view.state === "requested"
          ? "取消意图已入队但尚未送达，命令可能仍在运行。"
          : view.state === "unknown"
            ? "无法确认取消是否生效，命令可能仍在运行。"
            : "取消未成功，命令可能仍在运行。";
  return {
    outcome: view.state,
    stopped,
    cancellation: view,
    message: note,
    detail: {
      cancelId: view.cancelId,
      executionId: view.executionId,
      state: view.state,
      signalOutcome: view.signalOutcome,
      failureReason: view.failureReason,
      deliveredAt: view.deliveredAt,
      exitedAt: view.exitedAt,
    },
  };
}

/** 日志读取的可见事实：不完整一律显式。 */
function logDetail(view: z.infer<typeof executionLogReadViewSchema>) {
  const incomplete =
    view.logState === "gap" ||
    view.logState === "truncated" ||
    view.logState === "partial" ||
    view.gapRanges.length > 0;
  const note =
    view.logState === "none"
      ? "该执行尚无日志；这是确知的空，不是未收到。"
      : view.logState === "gap"
        ? "日志存在被裁掉的区段（gapRanges），从 availableFromSequence 重新读取；不要把缺口当作没有输出。"
        : view.logState === "truncated"
          ? "日志已按预算截断；已收到的帧不是全部输出。"
          : view.logState === "partial"
            ? "仅收到部分帧：未产生的部分仍是 unknown，不得当作执行已完成或没有输出。"
            : "日志已完整落盘到当前游标。";
  return {
    outcome: incomplete ? "incomplete" : "succeeded",
    logState: view.logState,
    incomplete,
    hasMore: view.hasMore,
    gapRanges: view.gapRanges,
    frames: view.frames,
    nextCursor: view.nextCursor,
    availableFromSequence: view.availableFromSequence,
    acknowledgedThroughSequence: view.acknowledgedThroughSequence,
    producedThroughSequence: view.producedThroughSequence,
    workerOnline: view.workerOnline,
    message: note,
  };
}

function result(request: RemoteAgentRequest, response: RemoteToolResponse): SproutToolResult {
  let details: Record<string, unknown>;
  let isError: boolean;
  if (response.outcome === "unknown") {
    details = {
      ...response,
      message: "远端请求结果未知；操作可能已执行。不要自动重试有副作用的操作。",
    };
    isError = true;
  } else if (response.outcome === "rejected") {
    details = { ...response };
    isError = true;
  } else if (!response.result.ok) {
    details = {
      outcome: "failed",
      error: response.result.error,
      requestId: response.result.requestId,
    };
    isError = true;
  } else if (request.call.type === "execution_cancel") {
    const parsed = executionCancellationViewSchema.safeParse(response.result.data);
    // 只能是对本次请求那一次执行的取消；其余一律不可信。
    const mismatched = parsed.success && parsed.data.executionId !== request.call.input.executionId;
    if (!parsed.success || mismatched) {
      details = {
        outcome: "unknown",
        reason: "invalid_response",
        message: "取消响应不可信；取消是否生效未知，命令可能仍在运行。",
      };
      isError = true;
    } else {
      details = { ...cancellationDetail(parsed.data), requestId: response.result.requestId };
      // 只有观测到退出才算停；delivered / requested / failed / unknown 都不是「已停」。
      isError = parsed.data.state === "failed" || parsed.data.state === "unknown";
    }
  } else if (request.call.type === "execution_log_read") {
    const parsed = executionLogReadViewSchema.safeParse(response.result.data);
    const mismatched = parsed.success && parsed.data.executionId !== request.call.input.executionId;
    if (!parsed.success || mismatched) {
      details = {
        outcome: "unknown",
        reason: "invalid_response",
        message: "日志响应不可信；是否存在输出未知。",
      };
      isError = true;
    } else {
      details = { ...logDetail(parsed.data), requestId: response.result.requestId };
      isError = false;
    }
  } else if (request.call.type === "execution_list") {
    const input = request.call.input;
    const parsed = holderExecutionListViewSchema.safeParse(response.result.data);
    if (
      !parsed.success ||
      parsed.data.executions.some(
        (view) =>
          view.projectId !== input.projectId ||
          view.environmentId !== input.environmentId ||
          view.authority === "history",
      )
    ) {
      details = { outcome: "unknown", reason: "invalid_response", message: "执行列表响应不可信。" };
      isError = true;
    } else {
      details = {
        outcome: "succeeded",
        data: parsed.data,
        requestId: response.result.requestId,
        message:
          "authority=inherited 是可接续读取的历史执行，原 holder/run 不变；取消使用 currentAuthorizationGeneration。",
      };
      isError = false;
    }
  } else {
    const { data, requestId: responseRequestId } = response.result;
    const outcome =
      "executionId" in data
        ? (data as { state: string }).state
        : "state" in data && data.state === "pending"
          ? "pending"
          : "succeeded";
    details = { outcome, data, requestId: responseRequestId };
    isError = ["failed", "rejected", "timed_out", "unknown"].includes(outcome);
  }
  return { content: [{ type: "text", text: JSON.stringify(details) }], details, isError };
}

/** 等待工具只比别的工具多声明一个 waitMs；身份与 Project 一样由宿主注入。 */
const leaseWaitToolInputSchema = remoteToolInputSchemas.sprout_lease_wait;

function validationFailure(message: string): SproutToolResult {
  const details = {
    outcome: "failed",
    error: { code: "validation_failed", message },
  };
  return { content: [{ type: "text", text: JSON.stringify(details) }], details, isError: true };
}

/**
 * 工具输入校验失败时的提示。`waitMs` 是 worker 快照窗口，已经不在工具面上，
 * 单独点名它并指向新的等待预算字段 `blockMs`，避免脚本按旧参数重试。
 */
function toolInputFailure(
  error: unknown,
  fallbackMessage = "远端工具参数无效；必须显式提供合法 environmentId，且不得声明调用者身份。",
): SproutToolResult {
  const leakedWaitMs =
    error instanceof z.ZodError &&
    error.issues.some(
      (issue) => issue.code === "unrecognized_keys" && issue.keys.includes("waitMs"),
    );
  return validationFailure(
    leakedWaitMs
      ? "远端工具参数无效；工具面不再接受 waitMs（那是线协议的 worker 快照字段），等待预算请用 blockMs（毫秒，0 表示不等待）。"
      : fallbackMessage,
  );
}

/** 读租约失败要把原始远端响应原样带回 `result()`，不能伪装成等待结果。 */
class LeaseWaitReadFailed extends Error {
  readonly response: RemoteToolResponse;
  constructor(response: RemoteToolResponse) {
    super("lease wait read failed");
    this.response = response;
  }
}

function leaseWaitRequest(environmentId: string, projectId: string): RemoteAgentRequest {
  return remoteAgentRequestSchema.parse({
    version: 2,
    call: { type: "lease_get", input: { projectId, environmentId } },
  });
}

function readLeaseView(response: RemoteToolResponse): LeaseView {
  if (response.outcome !== "response" || !response.result.ok)
    throw new LeaseWaitReadFailed(response);
  const data = response.result.data as { lease?: unknown };
  const parsed = leaseViewSchema.safeParse(data.lease);
  if (!parsed.success)
    throw new LeaseWaitReadFailed({ outcome: "unknown", reason: "invalid_response" });
  return parsed.data;
}

/** 等待可被取消：signal 中断时立即结束本次 sleep，由下一轮请求带回 cancelled。 */
function sleepUntilAborted(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout>;
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    timer = setTimeout(done, ms);
    if (signal?.aborted) done();
    else signal?.addEventListener("abort", done, { once: true });
  });
}

function leaseWaitResult(
  reason: LeaseWaitFailure,
  requestedMs: number,
  lease: LeaseView | undefined,
): SproutToolResult {
  const details = {
    outcome: reason,
    reason,
    requestedMs,
    waitedLease: lease ?? null,
    message:
      reason === "timed_out"
        ? `等待 ${requestedMs}ms 后租约仍不可用；本工具不抢占、不释放、也不通知持有者。是否结束当前 run 由你自行决定。`
        : "本分身已有一处等待在进行；同一身份同时只允许一次等待。",
  };
  return { content: [{ type: "text", text: JSON.stringify(details) }], details, isError: true };
}

/**
 * N1–N8：反复读 `lease_get`，直到拿到、不再有对象或到点（N5：阻塞当前 run）。
 * 全程只读轮询：不抢占、不释放、不向持有者发任何请求（N3），对持有者完全不可见。
 */
async function runLeaseWait(
  client: RemoteToolClient,
  environmentId: string,
  requestedMs: number | undefined,
  signal?: AbortSignal,
): Promise<SproutToolResult> {
  let lastRequest = leaseWaitRequest(environmentId, client.projectId);
  let lastResponse: RemoteToolResponse = { outcome: "unknown", reason: "transport_error" };
  let lastLease: LeaseView | undefined;
  try {
    const outcome = await waitForLease({
      // instanceId 由宿主注入；缺失时只退化成「不判断已持有」，不会冒充身份。
      requesterInstanceId: client.instanceId ?? "",
      requestedMs,
      deps: {
        readLease: async () => {
          lastRequest = leaseWaitRequest(environmentId, client.projectId);
          lastResponse = await client.request(lastRequest, signal);
          const lease = readLeaseView(lastResponse);
          lastLease = lease;
          return lease;
        },
        sleep: (ms) => sleepUntilAborted(ms, signal),
        now: () => new Date(),
      },
    });
    if (outcome.ok) return result(lastRequest, lastResponse);
    if (outcome.reason === "timed_out" && lastLease && lastLease.state === "held") {
      // 等待超时只上报事实：不抢占、不释放、不越权处置租约。
      const waitedMs = clampLeaseWaitMs(requestedMs);
      const report = remoteAgentRequestSchema.parse({
        version: 2,
        call: {
          type: "collab_system_report",
          input: {
            projectId: client.projectId,
            category: "lease_contention",
            scopeKey: environmentId,
            impact: `Machine 租约 ${environmentId} 等待超时，运行被阻塞`,
            summary: `等待 ${waitedMs}ms 后租约仍由另一执行者持有；本工具只上报事实，不抢占或释放租约。`,
            detail: {
              environmentId,
              requestedMs: waitedMs,
              holderInstanceId: lastLease.holderInstanceId,
              holderCrewChatId: lastLease.holderCrewChatId,
              generation: lastLease.generation,
            },
            refs: {
              ...(lastLease.machineId ? { machineId: lastLease.machineId } : {}),
              ...(lastLease.holderInstanceId
                ? { holderInstanceId: lastLease.holderInstanceId }
                : {}),
              ...(client.instanceId ? { waiterInstanceId: client.instanceId } : {}),
            },
          },
        },
      });
      await client.request(report, signal).catch(() => undefined);
    }
    return leaseWaitResult(outcome.reason, clampLeaseWaitMs(requestedMs), lastLease);
  } catch (error) {
    if (error instanceof LeaseWaitReadFailed) return result(lastRequest, error.response);
    return result(lastRequest, { outcome: "unknown", reason: "transport_error" });
  }
}

class ExecutionWaitReadFailed extends Error {
  constructor(readonly response: RemoteToolResponse) {
    super("execution wait read failed");
  }
}

function readExecutionView(
  response: RemoteToolResponse,
  projectId: string,
  environmentId: string,
  executionId: string,
): ExecutionView {
  if (response.outcome !== "response" || !response.result.ok)
    throw new ExecutionWaitReadFailed(response);
  const parsed = executionViewSchema.safeParse(response.result.data);
  if (
    !parsed.success ||
    parsed.data.projectId !== projectId ||
    parsed.data.environmentId !== environmentId ||
    parsed.data.executionId !== executionId
  ) {
    throw new ExecutionWaitReadFailed({ outcome: "unknown", reason: "invalid_response" });
  }
  return parsed.data;
}

/** 从一次响应里取出可信的 execution 视图；不可信时返回 undefined，由调用方按单次结果处理。 */
function readExecutionViewLoose(
  response: RemoteToolResponse,
  projectId: string,
  environmentId: string,
  executionId: string | undefined,
): ExecutionView | undefined {
  if (response.outcome !== "response" || !response.result.ok) return undefined;
  const parsed = executionViewSchema.safeParse(response.result.data);
  if (!parsed.success) return undefined;
  if (parsed.data.projectId !== projectId || parsed.data.environmentId !== environmentId)
    return undefined;
  if (executionId !== undefined && parsed.data.executionId !== executionId) return undefined;
  return parsed.data;
}

/**
 * 等待预算用尽是成功而不是失败：返回 pending、最后一次视图与同一个 executionId，
 * 并明确命令没有被取消。绝不自动 cancel 或重跑。
 */
function executionPendingResult(input: {
  reason: "not_waited" | "wait_budget_exhausted" | "aborted";
  environmentId: string;
  executionId: string | undefined;
  view: ExecutionView | undefined;
  requestedMs: number;
  effectiveMs: number;
  waitedMs: number;
}): SproutToolResult {
  const message =
    input.reason === "not_waited"
      ? "blockMs 为 0，本次没有等待，execution 可能仍在运行。命令没有被取消，这不是失败。绝不要重跑同一条命令，它可能已经产生了副作用。要继续等就调用 sprout_remote_execution_wait，它的默认预算就是续等预算。"
      : input.reason === "aborted"
        ? "调用被中止，等待提前结束，execution 可能仍在运行。命令没有被取消，也不是执行失败。绝不要重跑同一条命令，它可能已经产生了副作用。要继续等就调用 sprout_remote_execution_wait。"
        : `等待预算 ${input.effectiveMs}ms 已用尽，execution 可能仍在运行。命令没有被取消，这不是执行失败。绝不要重跑同一条命令，它可能已经产生了副作用。要继续等就调用 sprout_remote_execution_wait，它的默认预算就是续等预算。`;
  const details = {
    outcome: "pending",
    reason: input.reason,
    environmentId: input.environmentId,
    executionId: input.executionId ?? null,
    data: input.view ?? null,
    requestedMs: input.requestedMs,
    effectiveMs: input.effectiveMs,
    waitedMs: input.waitedMs,
    continueWith: {
      tool: "sprout_remote_execution_wait",
      arguments: { environmentId: input.environmentId, executionId: input.executionId },
    },
    message,
  };
  return { content: [{ type: "text", text: JSON.stringify(details) }], details, isError: false };
}

/**
 * 五个创建工具共用同一条阻塞路径：先提交一次，拿到的视图当作第一次读，
 * 再轮询同一个 executionId 到终态或预算用尽。预算从工具调用开始计时（提交往返计入），
 * 提交视图不重复读。
 */
async function runExecutionBlocking(
  client: RemoteToolClient,
  options: {
    request: RemoteAgentRequest;
    environmentId: string;
    requestedBlockMs?: number;
    defaultBlockMs: number;
    signal?: AbortSignal;
    now?: () => number;
  },
): Promise<SproutToolResult> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const effectiveMs = clampExecutionBlockMs(options.requestedBlockMs, options.defaultBlockMs);
  const deadlineMs = startedAt + effectiveMs;
  const requestedMs = options.requestedBlockMs ?? options.defaultBlockMs;
  // 预算用尽、没有等待、调用被中止要分开报：调用被中止时说「预算用尽」是假话。
  const budgetReason: "not_waited" | "wait_budget_exhausted" =
    effectiveMs === 0 ? "not_waited" : "wait_budget_exhausted";

  let request = options.request;
  let response: RemoteToolResponse;
  try {
    response = await client.request(request, options.signal);
  } catch {
    response = { outcome: "unknown", reason: "transport_error" };
  }
  let lastView = readExecutionViewLoose(
    response,
    client.projectId,
    options.environmentId,
    undefined,
  );
  // 没有可信视图时退回单次提交的既有结果语义（失败、断联、不可信响应）。
  if (!lastView) return result(request, response);
  const executionId = lastView.executionId;
  const pending = (
    reason: "not_waited" | "wait_budget_exhausted" | "aborted" = budgetReason,
  ): SproutToolResult =>
    executionPendingResult({
      reason,
      environmentId: options.environmentId,
      executionId,
      view: lastView,
      requestedMs,
      effectiveMs,
      // 没有等待就没有等待时长：`not_waited` 的秒表里只剩提交往返，报出来是噪声（CI 上出现过 1ms）。
      waitedMs: reason === "not_waited" ? 0 : now() - startedAt,
    });

  // 终态与单次 `execution_get` 同形。
  if (isTerminalExecutionState(lastView.state)) return result(request, response);
  // 已中止：给出 pending 与最后一次视图，executionId 不丢。
  if (options.signal?.aborted) return pending("aborted");

  try {
    const outcome = await waitForExecution({
      deadlineMs,
      firstView: lastView,
      deps: {
        readExecution: async () => {
          if (options.signal?.aborted)
            throw new ExecutionWaitReadFailed({ outcome: "unknown", reason: "cancelled" });
          request = buildRequest(
            "sprout_remote_execution_get",
            { environmentId: options.environmentId, executionId },
            client.projectId,
          ).request;
          response = await client.request(request, options.signal);
          if (options.signal?.aborted)
            throw new ExecutionWaitReadFailed({ outcome: "unknown", reason: "cancelled" });
          lastView = readExecutionView(
            response,
            client.projectId,
            options.environmentId,
            executionId,
          );
          return lastView;
        },
        sleep: (ms) => sleepUntilAborted(ms, options.signal),
        now: () => new Date(now()),
      },
    });
    if (outcome.ok) return result(request, response);
    lastView = outcome.view;
    return pending();
  } catch (error) {
    if (options.signal?.aborted) return pending("aborted");
    if (error instanceof ExecutionWaitReadFailed) {
      if (error.response.outcome === "unknown" && error.response.reason === "cancelled")
        return pending("aborted");
      return result(request, error.response);
    }
    return result(request, { outcome: "unknown", reason: "transport_error" });
  }
}

/**
 * 保留的续等工具：对已存在的 execution 阻塞到终态或预算用尽。
 * 工具面字段是 `blockMs`（默认 10 分钟，最多 15 分钟）；等待在扩展侧轮询既有 `execution_get`。
 */
async function runExecutionWait(
  client: RemoteToolClient,
  environmentId: string,
  executionId: string,
  blockMs: number | undefined,
  signal?: AbortSignal,
  now = Date.now,
): Promise<SproutToolResult> {
  const request = buildRequest(
    "sprout_remote_execution_get",
    { environmentId, executionId },
    client.projectId,
  ).request;
  let response: RemoteToolResponse = { outcome: "unknown", reason: "transport_error" };
  const startedAt = now();
  const budgetMs = clampExecutionWaitMs(blockMs);
  const cancelled = (): SproutToolResult => {
    const details = { outcome: "cancelled", message: "已取消等待；远程 execution 可能仍在运行。" };
    return { content: [{ type: "text", text: JSON.stringify(details) }], details, isError: false };
  };
  try {
    const outcome = await waitForExecution({
      deadlineMs: startedAt + budgetMs,
      deps: {
        readExecution: async () => {
          if (signal?.aborted)
            throw new ExecutionWaitReadFailed({ outcome: "unknown", reason: "cancelled" });
          response = await client.request(request, signal);
          if (signal?.aborted)
            throw new ExecutionWaitReadFailed({ outcome: "unknown", reason: "cancelled" });
          return readExecutionView(response, client.projectId, environmentId, executionId);
        },
        sleep: (ms) => sleepUntilAborted(ms, signal),
        now: () => new Date(now()),
      },
    });
    if (outcome.ok) return result(request, response);
    const details = {
      outcome: "timed_out",
      data: outcome.view,
      requestedMs: budgetMs,
      waitedMs: now() - startedAt,
      message: `等待 ${budgetMs}ms 后 execution 仍在跑；命令没有被取消，这不是执行失败，不要据此重试有副作用的操作。`,
    };
    return { content: [{ type: "text", text: JSON.stringify(details) }], details, isError: true };
  } catch (error) {
    if (signal?.aborted) return cancelled();
    if (error instanceof ExecutionWaitReadFailed) {
      if (error.response.outcome === "unknown" && error.response.reason === "cancelled")
        return cancelled();
      return result(request, error.response);
    }
    return result(request, { outcome: "unknown", reason: "transport_error" });
  }
}

export function registerRemoteTools(
  pi: Pick<SproutExtensionAPI, "registerTool">,
  client: RemoteToolClient,
): void {
  for (const name of Object.keys(remoteToolInputSchemas) as ToolName[]) {
    // 租约等待与 execution 续等都只在扩展侧轮询既有读取接口，因此单独注册。
    if (name === "sprout_lease_wait" || name === "sprout_remote_execution_wait") continue;
    pi.registerTool({
      name,
      label: name,
      description:
        descriptions[name] +
        " rejected=服务端明确拒绝，读 status/error.code/error.message 后先解决原因，不要盲目重试。",
      parameters: objectToolParameters(remoteToolInputSchemas[name], {
        unrepresentable: "any",
      }),
      async execute(_toolCallId, parameters, signal) {
        let built: BuiltRequest;
        try {
          built = buildRequest(name, parameters, client.projectId);
        } catch (error) {
          return toolInputFailure(error);
        }
        // 五个创建工具默认阻塞到终态；`execution_get` 保持立刻读一次当前快照。
        // environmentId 只在这里要求：创建工具的 schema 必填 environmentId，阻塞路径需要这个窄化。
        if (EXECUTION_CREATE_TOOLS.has(name)) {
          const environmentId = built.environmentId;
          if (!environmentId)
            return validationFailure("远端工具参数无效；必须显式提供合法 environmentId。");
          return runExecutionBlocking(client, {
            request: built.request,
            environmentId,
            requestedBlockMs: built.blockMs,
            defaultBlockMs: EXECUTION_BLOCK_DEFAULT_MS,
            signal,
          });
        }
        try {
          return result(built.request, await client.request(built.request, signal));
        } catch {
          return result(built.request, { outcome: "unknown", reason: "transport_error" });
        }
      },
    });
  }
  pi.registerTool({
    name: "sprout_lease_wait",
    label: "sprout_lease_wait",
    description:
      descriptions.sprout_lease_wait +
      " rejected=服务端明确拒绝，读 status/error.code/error.message 后先解决原因，不要盲目重试。",
    parameters: objectToolParameters(leaseWaitToolInputSchema, { unrepresentable: "any" }),
    async execute(_toolCallId, parameters, signal) {
      let input: z.infer<typeof leaseWaitToolInputSchema>;
      try {
        input = leaseWaitToolInputSchema.parse(parameters);
      } catch {
        return validationFailure(
          "等待工具参数无效；必须显式提供合法 environmentId（waitMs 可选，正整数），且不得声明调用者身份。",
        );
      }
      return runLeaseWait(client, input.environmentId, input.waitMs, signal);
    },
  });
  pi.registerTool({
    name: "sprout_remote_execution_wait",
    label: "sprout_remote_execution_wait",
    description:
      descriptions.sprout_remote_execution_wait +
      " rejected=服务端明确拒绝，读 status/error.code/error.message 后先解决原因，不要盲目重试。",
    parameters: objectToolParameters(remoteToolInputSchemas.sprout_remote_execution_wait, {
      unrepresentable: "any",
    }),
    async execute(_toolCallId, parameters, signal) {
      const parsed = remoteToolInputSchemas.sprout_remote_execution_wait.safeParse(parameters);
      if (!parsed.success)
        return toolInputFailure(
          parsed.error,
          "等待工具参数无效；必须提供合法 environmentId、executionId，blockMs 可选且为正整数，不得声明调用者身份或授权代次。",
        );
      const input = parsed.data;
      return runExecutionWait(
        client,
        input.environmentId,
        input.executionId,
        input.blockMs,
        signal,
      );
    },
  });
}
