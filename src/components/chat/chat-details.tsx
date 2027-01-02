import { useEffect, useState, type ReactNode } from "react";
import type { FormEvent } from "react";
import { Link, useRouter } from "@tanstack/react-router";
import { ArrowLeft, ChevronRight, PanelRightClose, ShieldCheck } from "lucide-react";
import { agentDetailFromChat } from "../agent/agent-detail-search";
import { chatTimeLabel } from "./format";
import { ChatCommandMenu } from "./chat-command-menu";
import type { AgentProfile, AgentResult, ProjectMember } from "../../contracts/agent";
import type { Chat, ChatMember, ChatSession } from "../../contracts/chat";
import { chatDisplayTitle } from "../../contracts/chat";
import { CREW_RULES_MAX_LENGTH } from "../../contracts/prompt";
import type { ChatInfoView, ChatRunAggregate, InfoHubResult } from "../../contracts/info-hub";
import type { TurnContextReadResult } from "../../contracts/turn-context";
import type { AppError } from "../../contracts/result";
import { ID_PREFIXES, newId } from "../../contracts/ids";
import { toAppError } from "../../contracts/result";
import {
  addCrewMemberFn,
  archiveCrewFn,
  clearChatTitleFn,
  removeCrewMemberFn,
  setCrewLeadFn,
  setCrewRulesFn,
  updateChatTitleFn,
} from "../../server/functions/chat";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { ChatErrorNotice } from "./chat-error-notice";
import { Field } from "../ui/field";
import { Textarea } from "../ui/textarea";
import { ChatAvatar } from "./chat-avatar";
import { ChatTitleEditor } from "./chat-title-editor";
import { ChatActivityFacts } from "../info-hub/chat-activity";
import { visibleLeases } from "../machine/lease-view";
import { TaskAssociations } from "../tasks/task-associations";
import { governanceNote } from "./chat-governance";
import { MemberRemovalBlockers } from "../project/member-removal-blockers";
import type { ChatMachineFacts } from "./chat-loader";
import { LeaseOverview } from "../machine/lease-panel";

function memberKey(member: Pick<ChatMember, "memberKind" | "memberId">) {
  return `${member.memberKind}:${member.memberId}`;
}

function ownerKey(kind: "human" | "agent", id: string) {
  return `${kind}:${id}`;
}

/** 右侧常驻详情：成员、Owner、活动三段默认展开，治理动作只在这里出现。 */
export function ChatDetails({
  projectId,
  session,
  humanUserId,
  humanName,
  members,
  profile,
  info,
  turnContext,
  projectMembers,
  projectProfiles,
  machineFacts = null,
  machineFactsError,
  onBrowseMachine,
  tabs,
  onClose,
  crewRail,
  onChanged,
}: {
  projectId: string;
  crewRail?: ReactNode;
  session: ChatSession;
  humanUserId: string;
  humanName: string;
  members: AgentResult<ChatMember[]>;
  profile: AgentResult<AgentProfile> | null;
  info: AgentResult<ChatInfoView>;
  turnContext: InfoHubResult<TurnContextReadResult> | null;
  activity?: ChatRunAggregate;
  projectMembers: ProjectMember[];
  projectProfiles: AgentProfile[];
  machineFacts?: ChatMachineFacts | null;
  machineFactsError?: AppError;
  /** 租约那一行的「浏览文件」：换右栏的文件来源，与租约状态无关。 */
  onBrowseMachine?: (machineId: string) => void;
  /** 右栏的页签：给了就顶掉「会话详情」标题，两个页签在两个视图里都在。 */
  tabs?: ReactNode;
  onClose: () => void;
  onChanged: () => void;
}) {
  const chat = session.chat;
  const infoMembers = info.ok ? info.data.members : [];
  const names = new Map(infoMembers.map((member) => [memberKey(member), member.displayName]));
  const profileNames = new Map(projectProfiles.map((entry) => [entry.id, entry.name]));
  const instanceId = session.kind === "dm" ? session.instance.id : session.instances[0]?.instanceId;
  const firstAgent = infoMembers.find((member) => member.memberKind === "agent");
  const agentName = profile?.ok
    ? profile.data.name
    : (firstAgent?.displayName ??
      (session.kind === "dm" ? undefined : session.instances[0]?.profileName) ??
      "Agent");
  const ownerName =
    chat.owner.kind === "human"
      ? (infoMembers.find(
          (member) => member.memberKind === "human" && member.memberId === chat.owner.id,
        )?.displayName ?? (chat.owner.id === humanUserId ? humanName || "你" : "Human"))
      : (infoMembers.find(
          (member) => member.memberKind === "agent" && member.memberId === chat.owner.id,
        )?.displayName ??
        profileNames.get(chat.owner.id) ??
        "Agent");
  // 治理事实只读领域层算好的那一份（裁定 d45）：页面不抄能力表、不比 owner。
  // Agent 当 owner 时，`canChangeOwner` 已经包含 d6 的 Project 创建者兜底。
  const governance = session.governance;
  const currentMembers: ChatMember[] = members.ok ? members.data : [];
  const governanceCopy = governanceNote(chat.kind, governance);
  // 资料块跟着成员行的选中态；默认不选中，Crew 里因此没有「第一个 Agent」的猜测。
  // DM 只有一个 Agent 成员、没有歧义，沿用 P4b 的默认展示。
  const [selectedMember, setSelectedMember] = useState<string | null>(null);

  const [activityOpen, setActivityOpen] = useState(false);
  const soleDmAgent =
    chat.kind === "dm" ? currentMembers.filter((m) => m.memberKind === "agent") : [];
  const detailKey = selectedMember ?? (soleDmAgent.length === 1 ? memberKey(soleDmAgent[0]) : null);
  const detailMember = detailKey
    ? currentMembers.find((member) => memberKey(member) === detailKey)
    : undefined;
  const detailName = detailMember
    ? (names.get(memberKey(detailMember)) ??
      (detailMember.memberKind === "human"
        ? detailMember.memberId === humanUserId
          ? humanName || "你"
          : "Human"
        : (profileNames.get(detailMember.memberId) ?? "Agent")))
    : undefined;
  const detailProfile =
    detailMember?.memberKind === "agent"
      ? chat.kind === "dm" && profile?.ok
        ? profile.data
        : projectProfiles.find((entry) => entry.id === detailMember.memberId)
      : undefined;
  const currentKeys = new Set(currentMembers.map(memberKey));
  const allAgents = projectMembers.map((member) => ({
    id: member.agentProfileId,
    name: profileNames.get(member.agentProfileId) ?? "Agent",
  }));
  const addableAgents = allAgents.filter((agent) => !currentKeys.has(ownerKey("agent", agent.id)));

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="chat-details" data-chat-id={chat.id}>
      <header className="flex min-h-15.25 items-center gap-2 border-b border-border px-5 max-desktop:min-h-19 max-desktop:px-3 max-desktop:py-3.5">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          data-testid="back-to-chat"
          aria-label="返回聊天"
          title="返回聊天"
          onClick={onClose}
          className="hidden max-desktop:inline-flex"
        >
          <Icon as={ArrowLeft} />
        </Button>
        {tabs ? (
          <>
            {tabs}
            <div className="min-w-0 flex-1" />
          </>
        ) : (
          <h2 className="min-w-0 flex-1 truncate text-[13px]">会话详情</h2>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          data-testid="close-inspector"
          aria-label="收起会话详情"
          title="收起会话详情"
          onClick={onClose}
          className="max-desktop:hidden"
        >
          <Icon as={PanelRightClose} />
        </Button>
      </header>
      {crewRail}
      <div className={`min-h-0 flex-1 overflow-y-auto ${activityOpen ? "pb-12" : ""}`}>
        {/* DM 只有两位参与者，成员清单没有信息量：把对方的资料整块提到最上面，成员段不再渲染。 */}
        {chat.kind === "dm" && detailMember && (
          <section
            data-testid="chat-details-counterpart"
            className="border-b border-border px-5 py-5"
          >
            <MemberIdentity
              name={detailName ?? agentName}
              profile={detailProfile}
              chat={chat}
              error={profile && !profile.ok ? profile.error : undefined}
            />
          </section>
        )}
        <section
          data-testid="inspector-tasks"
          className="space-y-3 border-b border-border px-5 py-5"
        >
          <h3 className="text-xs font-medium">Task 摘要</h3>
          {info.ok ? (
            <TaskAssociations projectId={projectId} items={info.data.tasks.items} />
          ) : (
            <ChatErrorNotice error={info.error} testId="info-hub-tasks-error" />
          )}
        </section>
        {/* DM 只有两位参与者，成员清单没有信息量：成员段整段不给 DM 渲染。 */}
        {chat.kind !== "dm" && (
          <details
            open
            data-testid="chat-details-members"
            className="group border-b border-border px-5 py-4"
          >
            <summary className="flex min-h-8 cursor-pointer list-none items-center justify-between gap-2 text-xs font-medium [&::-webkit-details-marker]:hidden">
              <span>成员</span>
              <span className="flex items-center gap-2 text-[10px] font-normal text-muted-foreground">
                {members.ok ? `${members.data.length} 位成员` : "成员读取失败"}
                <Icon
                  as={ChevronRight}
                  size={12}
                  className="transition-transform group-open:rotate-90"
                />
              </span>
            </summary>
            <div className="space-y-3 pt-3">
              {!members.ok ? (
                <ChatErrorNotice error={members.error} testId="chat-load-error" />
              ) : (
                <ul data-testid="inspector-member-list" className="space-y-1.5">
                  {currentMembers.map((member) => {
                    const key = memberKey(member);
                    // 这一行是不是 Owner 行：展示用的事实，不是权限判定（能不能治理来自 governance）。
                    const isOwnerRow =
                      chat.owner.kind === member.memberKind && chat.owner.id === member.memberId;
                    const name =
                      names.get(key) ??
                      (member.memberKind === "human"
                        ? member.memberId === humanUserId
                          ? humanName || "你"
                          : "Human"
                        : (profileNames.get(member.memberId) ?? "Agent"));
                    // 能力判定来自领域层；「所有者不能被移出」是数据事实（chat.owner），不是权限比较。
                    const isLeadRow =
                      member.memberKind === "agent" && chat.leadProfileId === member.memberId;
                    const canRemove = governance.canChangeMembers && !isOwnerRow && !isLeadRow;
                    // Agent 成员行可选中，选中后资料块展示这一位的职位与 persona。
                    const row =
                      member.memberKind === "agent" ? (
                        <button
                          type="button"
                          data-testid="chat-member-select"
                          data-member-key={key}
                          aria-pressed={detailKey === key}
                          aria-label={`查看 ${name} 的资料`}
                          onClick={() => setSelectedMember(detailKey === key ? null : key)}
                          className="flex min-w-0 flex-1 items-center gap-2 rounded-control border border-transparent px-1 py-0.5 text-left hover:border-input aria-pressed:border-border aria-pressed:bg-selected"
                        >
                          <ChatAvatar name={name} small />
                          <span className="min-w-0 flex-1 truncate text-[11px]">{name}</span>
                        </button>
                      ) : (
                        <div className="flex min-w-0 flex-1 items-center gap-2 px-1 py-0.5">
                          <ChatAvatar name={name} human small />
                          <span className="min-w-0 flex-1 truncate text-[11px]">{name}</span>
                        </div>
                      );
                    return (
                      <li key={key} className="flex items-center gap-2">
                        {row}
                        {isOwnerRow && (
                          <span className="rounded-[3px] border border-border px-1 text-[9px] text-muted-foreground">
                            Owner
                          </span>
                        )}
                        {isLeadRow && (
                          <span
                            data-testid="chat-member-lead-badge"
                            className="rounded-[3px] border border-border px-1 text-[9px] text-muted-foreground"
                          >
                            LEAD
                          </span>
                        )}
                        {canRemove && (
                          <RemoveMemberButton
                            chatId={chat.id}
                            revision={chat.governanceRevision}
                            memberKind={member.memberKind}
                            memberId={member.memberId}
                            memberName={name}
                            onChanged={onChanged}
                          />
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {chat.kind === "crew" && (
                <div className="flex flex-wrap items-center gap-2">
                  {governance.canChangeMembers ? (
                    <AddMemberDialog
                      chatId={chat.id}
                      revision={chat.governanceRevision}
                      agents={addableAgents}
                      onChanged={onChanged}
                    />
                  ) : (
                    <p
                      data-testid="chat-member-note"
                      className="text-[10px] leading-5 text-muted-foreground"
                    >
                      成员决定谁能收到消息与唤醒；仍在活动 run 或持有租约的成员不能直接移除。
                    </p>
                  )}
                </div>
              )}
              {detailMember && (
                <div className="border-t border-border pt-3">
                  <MemberIdentity
                    name={detailName ?? agentName}
                    profile={detailProfile}
                    chat={chat}
                    error={profile && !profile.ok ? profile.error : undefined}
                  />
                </div>
              )}
            </div>
          </details>
        )}
        {/* 多 Crew 并存后，改任 lead 与归档是 Crew 自己的治理动作，收进一个入口。 */}
        {chat.kind === "crew" && (
          <section data-testid="chat-details-crew" className="border-b border-border px-5 py-4">
            <CrewGovernanceDialog
              projectId={projectId}
              chat={chat}
              governance={governance}
              agents={currentMembers
                .filter((member) => member.memberKind === "agent")
                .map((member) => ({
                  id: member.memberId,
                  name:
                    names.get(memberKey(member)) ?? profileNames.get(member.memberId) ?? "Agent",
                }))}
              onChanged={onChanged}
            />
          </section>
        )}
        {/* DM 保持 P4b 形状：没有独立成员治理，因此不渲染治理段。 */}
        {chat.kind !== "dm" && (
          <details
            open
            data-testid="chat-details-owner"
            className="group border-b border-border px-5 py-4"
          >
            <summary className="flex min-h-8 cursor-pointer list-none items-center justify-between gap-2 text-xs font-medium [&::-webkit-details-marker]:hidden">
              <span>Owner</span>
              <span className="flex items-center gap-2 text-[10px] font-normal text-muted-foreground">
                <span data-testid="chat-owner-name">
                  {ownerName}
                  {ownerName !== (chat.owner.kind === "human" ? "Human" : "Agent") &&
                    `（${chat.owner.kind === "human" ? "Human" : "Agent"}）`}
                </span>
                <Icon
                  as={ChevronRight}
                  size={12}
                  className="transition-transform group-open:rotate-90"
                />
              </span>
            </summary>
            <div className="space-y-3 pt-3">
              <dl className="grid grid-cols-[4rem_minmax(0,1fr)] gap-y-1.5 text-[11px]">
                <dt className="text-muted-foreground">治理版本</dt>
                <dd data-testid="chat-governance-revision">{chat.governanceRevision}</dd>
                <dt className="text-muted-foreground">标题</dt>
                <dd data-testid="chat-details-title" className="break-words">
                  {chatDisplayTitle(chat, [agentName])}
                </dd>
              </dl>
              <div className="flex flex-wrap items-center gap-2">
                {governance.canRenameTitle && (
                  <ChatTitleEditor
                    chat={chat}
                    currentName={agentName}
                    submit={(title) => updateChatTitleFn({ data: { chatId: chat.id, title } })}
                    restore={() => clearChatTitleFn({ data: { chatId: chat.id } })}
                    onChanged={onChanged}
                    variant="button"
                  />
                )}
              </div>
              {governanceCopy && (
                <p
                  data-testid="chat-governance-note"
                  className="text-[10px] leading-5 text-muted-foreground"
                >
                  {governanceCopy}
                </p>
              )}
            </div>
          </details>
        )}
        {/* 当前运行状态在中栏展示；活动段按需展开诊断。 */}
        <details
          data-testid="chat-details-activity"
          className="group px-5 py-4"
          onToggle={(event) => setActivityOpen(event.currentTarget.open)}
        >
          <summary className="flex min-h-8 cursor-pointer list-none items-center justify-between gap-2 text-xs font-medium [&::-webkit-details-marker]:hidden">
            <span>活动</span>
            <span className="flex items-center gap-2 text-[10px] font-normal text-muted-foreground">
              运行与记录
              <Icon
                as={ChevronRight}
                size={12}
                className="transition-transform group-open:rotate-90"
              />
            </span>
          </summary>
          <div className="space-y-4 pt-3">
            {!info.ok ? (
              <ChatErrorNotice error={info.error} testId="info-hub-chat-error" />
            ) : (
              <ChatActivityFacts info={info.data} turnContext={turnContext} />
            )}
            {/* 未接入 Machine 时给一条诊断提示；它属于「读取诊断」，不占右栏可见区。 */}
            {!machineFacts && (
              <div className="flex items-center justify-between gap-3">
                <span className="text-[10px] text-muted-foreground">Machine / Worker</span>
                <span
                  data-testid="chat-machines-notice"
                  className="rounded-control border border-border px-1.75 py-0.75 text-[10px] text-muted-foreground"
                >
                  {machineFactsError ? "读取失败" : "未接入，P4b 集成"}
                </span>
              </div>
            )}
          </div>
        </details>
        {/* 租约是「当前事实」，不是历史记录：它不能跟着活动折叠一起默认收起。收起时
            `chat-machine-facts` 整块 hidden，`scripts/verify/z-lease-integration.sh` 会在真实会话页等待它可见。
            没有租约、也没读失败时这里什么都不渲染（hideEmpty 的判据提前到这里），
            右栏在无租约时与折叠版完全一致。 */}
        {((machineFacts && visibleLeases(machineFacts.leases, machineFacts.projectId).length > 0) ||
          machineFactsError) && (
          <div data-testid="chat-details-machines" className="border-t border-border px-5 py-4">
            <div className="space-y-4">
              {/* 读到租约事实时不再解释「与 Project settings 同一份」：租约块自己就是答案；
                  读失败才需要这里说明。 */}
              {machineFactsError && (
                <ChatErrorNotice error={machineFactsError} testId="chat-machine-error" />
              )}
              {machineFacts && (
                <div data-testid="chat-machine-facts" className="space-y-4">
                  {/* 只呈现既有租约状态；远端操作的表格、柱状汇总与说明留在 Machine 详情页。 */}
                  <LeaseOverview
                    projectId={machineFacts.projectId}
                    machines={machineFacts.machines}
                    leases={machineFacts.leases}
                    holderNames={machineFacts.holderNames}
                    escrowNames={{
                      chats: machineFacts.chatNames ?? {},
                      chatKinds: machineFacts.chatKinds ?? {},
                      agents: machineFacts.agentNames ?? {},
                    }}
                    dense
                    showDenseNote={false}
                    hideEmpty
                    browseLink={
                      onBrowseMachine
                        ? (lease) =>
                            lease.machineId ? (
                              <button
                                type="button"
                                data-testid={`lease-browse-${lease.machineId}`}
                                onClick={() => onBrowseMachine(lease.machineId!)}
                                className="underline underline-offset-2 hover:text-foreground"
                              >
                                浏览文件
                              </button>
                            ) : null
                        : undefined
                    }
                    testId="chat-leases"
                  />
                </div>
              )}
            </div>
          </div>
        )}
        <details
          open
          data-testid="chat-details-conversation"
          className="group border-t border-border px-5 py-4"
        >
          <summary className="flex min-h-8 cursor-pointer list-none items-center justify-between gap-2 text-xs font-medium [&::-webkit-details-marker]:hidden">
            <span>会话</span>
            <Icon
              as={ChevronRight}
              size={12}
              className="transition-transform group-open:rotate-90"
            />
          </summary>
          <div className="space-y-3 pt-3">
            {/* 会话自身的事实单独成段：时间不再挂在成员列表下面，成员段只讲成员。 */}
            <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-y-1 text-[11px]">
              {/* 群与频道可能有多个分身，单独一行只能指其中一个；DM 仍是一对一指代。 */}
              {chat.kind === "dm" && (
                <>
                  <dt className="text-muted-foreground">分身 Instance ID</dt>
                  <dd
                    data-testid="inspector-instance-id"
                    className="break-all font-mono text-[10px] leading-5 text-muted-foreground"
                  >
                    {instanceId ?? "（还没有分身实例）"}
                  </dd>
                </>
              )}
              {info.ok && info.data.archived && (
                <>
                  <dt className="text-muted-foreground">归档状态</dt>
                  <dd data-testid="inspector-archived">已归档</dd>
                </>
              )}
              <dt className="text-muted-foreground">最后消息时间</dt>
              <dd className="whitespace-nowrap">
                {!info.ok ? (
                  "未知"
                ) : info.data.messages.latestAt ? (
                  <time
                    data-testid="inspector-message-latest-at"
                    dateTime={info.data.messages.latestAt}
                  >
                    {chatTimeLabel(info.data.messages.latestAt)}
                  </time>
                ) : (
                  <span data-testid="inspector-message-latest-at">（还没有消息）</span>
                )}
              </dd>
              <dt className="text-muted-foreground">可见范围</dt>
              {/* 可见范围是会话自身的事实，随会话段走，不再单独占一条页脚。 */}
              <dd data-testid="inspector-visibility">仅 Project 成员可见</dd>
            </dl>
            {/* 复制 Chat ID 是核对用的次要操作，与段内主事实错开一档字号。 */}
            <div className="-mt-1 flex items-center">
              <CopyChatIdButton chatId={chat.id} />
            </div>
          </div>
        </details>
        {!machineFacts && (
          <p className="flex gap-2 px-5 pt-5 text-[10px] leading-5 text-muted-foreground">
            <Icon as={ShieldCheck} size={14} className="mt-0.5" />
            分析基于固定快照。分身可以读取仓库；远端操作的日志读取与取消在 Machine 详情页进行。
          </p>
        )}
      </div>
      <ChatCommandMenu chat={chat} />
    </div>
  );
}

function AddMemberDialog({
  chatId,
  revision,
  agents,
  onChanged,
}: {
  chatId: string;
  revision: number;
  agents: { id: string; name: string }[];
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState(agents[0]?.id ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<AppError | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || pending) return;
    setPending(true);
    setError(null);
    try {
      const result = await addCrewMemberFn({
        data: {
          chatId,
          member: { kind: "agent", id: selected },
          expectedRevision: revision,
        },
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setOpen(false);
      onChanged();
    } catch (cause) {
      setError(toAppError(cause, newId(ID_PREFIXES.request)));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        data-testid="chat-member-add"
        data-governance-action="member_add"
        render={<Button type="button" variant="secondary" size="sm" />}
      >
        添加成员
      </DialogTrigger>
      <DialogContent data-testid="chat-member-add-dialog">
        <DialogHeader>
          <DialogTitle>添加成员</DialogTitle>
          <DialogDescription>
            只列出尚未加入本 Crew 的 Project Agent。首个加入者成为 lead。
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          {agents.length === 0 ? (
            <p className="text-[11px] text-muted-foreground">没有可添加的 Agent。</p>
          ) : (
            <select
              data-testid="chat-member-add-select"
              value={selected}
              onChange={(event) => setSelected(event.target.value)}
              className="min-h-8.5 w-full rounded-control border border-input bg-background px-2.5 text-xs"
            >
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </select>
          )}
          {error && <ChatErrorNotice error={error} testId="chat-member-add-error" />}
          <div className="flex justify-end">
            <Button type="submit" data-testid="chat-member-add-submit" loading={pending}>
              添加
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function RemoveMemberButton({
  chatId,
  revision,
  memberKind,
  memberId,
  memberName,
  onChanged,
}: {
  chatId: string;
  revision: number;
  memberKind: "human" | "agent";
  memberId: string;
  memberName: string;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  async function remove() {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      const result = await removeCrewMemberFn({
        data: {
          chatId,
          member: { kind: memberKind, id: memberId },
          expectedRevision: revision,
        },
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setOpen(false);
      onChanged();
    } catch (cause) {
      setError(toAppError(cause, newId(ID_PREFIXES.request)));
    } finally {
      setPending(false);
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (pending) return;
        setOpen(next);
        if (!next) setError(null);
      }}
    >
      <DialogTrigger
        data-testid="chat-member-remove"
        data-governance-action="member_remove"
        aria-label={`移除 ${memberName}`}
        title="移除成员"
        render={<Button type="button" variant="ghost" size="icon-xs" />}
      >
        ×
      </DialogTrigger>
      <DialogContent data-testid="chat-member-remove-dialog">
        <DialogHeader>
          <DialogTitle>移除成员</DialogTitle>
          <DialogDescription>
            把 {memberName} 移出这个群？移出后 TA 不再收到这个群的消息，历史消息保留。
          </DialogDescription>
        </DialogHeader>
        {error && <ChatErrorNotice error={error} testId="chat-member-remove-error" />}
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="ghost"
            data-testid="chat-member-remove-cancel"
            disabled={pending}
            onClick={() => setOpen(false)}
          >
            取消
          </Button>
          <Button
            type="button"
            data-testid="chat-member-remove-confirm"
            loading={pending}
            onClick={() => void remove()}
          >
            移除
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

type LeadChangeNotice = {
  fromName: string;
  toName: string;
  crewEpoch: number;
  governanceRevision: number;
};

/** Crew 治理入口：右栏只留一个按钮，规则、改任 lead 与归档都在弹窗里完成。 */
function CrewGovernanceDialog({
  projectId,
  chat,
  governance,
  agents,
  onChanged,
}: {
  projectId: string;
  chat: Chat;
  governance: ChatSession["governance"];
  agents: { id: string; name: string }[];
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(chat.governanceRevision);

  useEffect(() => {
    setRevision(chat.governanceRevision);
  }, [chat.governanceRevision]);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        data-testid="crew-governance-open"
        render={
          <Button type="button" variant="secondary" size="sm" className="w-full justify-between" />
        }
      >
        <span className="flex items-center gap-2">
          <Icon as={ShieldCheck} size={14} />
          Crew 治理
        </span>
        <Icon as={ChevronRight} size={12} className="text-muted-foreground" />
      </DialogTrigger>
      <DialogContent
        data-testid="crew-governance-dialog"
        className="flex max-h-[90dvh] w-[640px] max-w-[calc(100%-2.5rem)] flex-col gap-5 overflow-hidden p-6 max-desktop:p-5"
      >
        <DialogHeader className="shrink-0">
          <DialogTitle>Crew 治理</DialogTitle>
          <DialogDescription>
            规则只注入当前 Crew lead 的 system prompt；改任 lead 会推进 crew
            epoch；归档保留历史消息。
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 space-y-5 overflow-y-auto pr-1">
          <CrewRulesSection
            chat={chat}
            revision={revision}
            canEdit={governance.canChangeCrewRules}
            onRevisionChange={setRevision}
            onChanged={onChanged}
          />
          {governance.canChangeLead ? (
            <>
              <CrewLeadSection
                chatId={chat.id}
                revision={revision}
                currentLeadProfileId={chat.leadProfileId}
                agents={agents}
                onRevisionChange={setRevision}
                onChanged={onChanged}
              />
              <CrewArchiveSection projectId={projectId} chatId={chat.id} onArchived={onChanged} />
            </>
          ) : (
            <p
              data-testid="chat-crew-note"
              className="border-t border-border pt-4 text-[11px] leading-6 text-muted-foreground"
            >
              {governance.readOnlyReason ?? "只有 Crew 的 Human owner 可以改任 lead 与归档。"}
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * 改任 lead：候选取当前 Crew 的 Agent 成员。
 * 失败不吞成一句通用错误：领域层抛出的成员移除 blocker（活动 run / 租约 / 负责人职责 /
 * DM 已分配 Task）原样列出，资源责任那一档则保留领域层给出的具体文案。
 */
function CrewLeadSection({
  chatId,
  revision,
  currentLeadProfileId,
  agents,
  onRevisionChange,
  onChanged,
}: {
  chatId: string;
  revision: number;
  currentLeadProfileId?: string;
  agents: { id: string; name: string }[];
  onRevisionChange: (revision: number) => void;
  onChanged: () => void;
}) {
  const [selected, setSelected] = useState(currentLeadProfileId ?? agents[0]?.id ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const [changed, setChanged] = useState<LeadChangeNotice | null>(null);
  const agentName = (profileId?: string) =>
    profileId ? (agents.find((agent) => agent.id === profileId)?.name ?? "Agent") : "未指定 lead";

  useEffect(() => {
    setChanged(null);
    setError(null);
  }, [chatId]);

  const fallbackLeadId = agents[0]?.id ?? "";
  useEffect(() => {
    setSelected(currentLeadProfileId ?? fallbackLeadId);
  }, [currentLeadProfileId, fallbackLeadId]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || pending) return;
    setPending(true);
    setError(null);
    setChanged(null);
    try {
      const result = await setCrewLeadFn({
        data: { chatId, leadProfileId: selected, expectedRevision: revision },
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      onRevisionChange(result.data.governanceRevision);
      setChanged({
        fromName: agentName(currentLeadProfileId),
        toName: agentName(result.data.leadProfileId),
        crewEpoch: result.data.crewEpoch,
        governanceRevision: result.data.governanceRevision,
      });
      onChanged();
    } catch (cause) {
      setError(toAppError(cause, newId(ID_PREFIXES.request)));
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="space-y-3 border-t border-border pt-4">
      <div>
        <h3 className="text-xs font-medium">改任 lead</h3>
        <p className="mt-1 text-[11px] leading-6 text-muted-foreground">
          只能从当前 Crew 的 Agent 成员中选择。改任会推进 crew epoch，旧委派与资源授权随之失效。
        </p>
      </div>
      <form onSubmit={submit} className="space-y-3">
        {agents.length === 0 ? (
          <p className="text-[11px] text-muted-foreground">这个 Crew 还没有 Agent 成员。</p>
        ) : (
          <select
            data-testid="crew-lead-select"
            value={selected}
            onChange={(event) => setSelected(event.target.value)}
            className="min-h-8.5 w-full rounded-control border border-input bg-background px-2.5 text-xs"
          >
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.name}
                {agent.id === currentLeadProfileId ? "（当前 lead）" : ""}
              </option>
            ))}
          </select>
        )}
        {error && (
          <div className="space-y-2">
            {error.code === "project_member_removal_blocked" ? (
              <>
                <p className="text-xs leading-6">换下当前 lead 前，先处理以下事项：</p>
                <MemberRemovalBlockers details={error.details} />
              </>
            ) : (
              <ChatErrorNotice error={error} testId="crew-lead-error" />
            )}
            <p data-testid="crew-lead-no-write" className="text-xs leading-6 text-muted-foreground">
              本次没有写入任何数据：lead、crew_epoch 与治理版本都未变。
            </p>
          </div>
        )}
        <div className="flex justify-end">
          <Button type="submit" data-testid="crew-lead-submit" loading={pending}>
            改任
          </Button>
        </div>
      </form>
      {changed && (
        <p
          role="status"
          data-testid="crew-lead-changed"
          data-crew-epoch={changed.crewEpoch}
          data-governance-revision={changed.governanceRevision}
          className="text-[11px] leading-5 text-muted-foreground"
        >
          已改任 {changed.fromName} → {changed.toName}；crew_epoch {changed.crewEpoch}，治理版本{" "}
          {changed.governanceRevision}。
        </p>
      )}
    </section>
  );
}

/** Crew 规则：弹窗里直接编辑，提交失败保留草稿，保存后由父级刷新会话。 */
function CrewRulesSection({
  chat,
  revision,
  canEdit,
  onRevisionChange,
  onChanged,
}: {
  chat: Chat;
  revision: number;
  canEdit: boolean;
  onRevisionChange: (revision: number) => void;
  onChanged: () => void;
}) {
  const current = chat.crewRules ?? "";
  const [draft, setDraft] = useState(current);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const dirty = draft.trim() !== current;

  useEffect(() => {
    setDraft(chat.crewRules ?? "");
    setError(null);
  }, [chat.id, chat.crewRules]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !dirty) return;
    setPending(true);
    setError(null);
    try {
      const result = await setCrewRulesFn({
        data: { chatId: chat.id, rules: draft, expectedRevision: revision },
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setDraft(result.data.crewRules ?? "");
      onRevisionChange(result.data.governanceRevision);
      onChanged();
    } catch (cause) {
      setError(toAppError(cause, newId(ID_PREFIXES.request)));
    } finally {
      setPending(false);
    }
  }

  return (
    <section data-testid="crew-rules" className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium">Crew 规则</h3>
        <span data-testid="crew-rules-status" className="text-[10px] text-muted-foreground">
          {current ? "已设置" : "未设置"}
        </span>
      </div>
      {canEdit ? (
        <form
          onSubmit={submit}
          aria-busy={pending}
          data-testid="crew-rules-form"
          className="space-y-3"
        >
          <Field
            label="规则"
            htmlFor={`crew-rules-input-${chat.id}`}
            hint={`只注入当前 Crew lead 的 system prompt；委派出去的 worker 不会带上。下一轮运行生效。${draft.length} / ${CREW_RULES_MAX_LENGTH}`}
          >
            <Textarea
              id={`crew-rules-input-${chat.id}`}
              data-testid="crew-rules-input"
              value={draft}
              rows={8}
              maxLength={CREW_RULES_MAX_LENGTH}
              disabled={pending}
              placeholder="写清固定约束、做事顺序与交付标准，例如必须先读哪些文档、哪些操作需要先确认。"
              onChange={(event) => {
                setDraft(event.target.value.slice(0, CREW_RULES_MAX_LENGTH));
                setError(null);
              }}
            />
          </Field>
          {error && <ChatErrorNotice error={error} testId="crew-rules-error" />}
          <div className="flex justify-end">
            <Button
              type="submit"
              data-testid="crew-rules-save"
              data-governance-action="crew_rules_change"
              loading={pending}
              disabled={pending || !dirty}
            >
              保存
            </Button>
          </div>
        </form>
      ) : (
        <div className="space-y-2">
          <p
            data-testid="crew-rules-readonly"
            className="whitespace-pre-wrap break-words rounded-control border border-border bg-secondary/30 p-3 text-xs leading-6 text-foreground"
          >
            {current || "未设置规则。"}
          </p>
          <p className="text-[10px] leading-5 text-muted-foreground">
            只有 Crew 的 Human owner 可以编辑规则。
          </p>
        </div>
      )}
    </section>
  );
}

/** 归档 Crew：弹窗内二次确认后调领域层；阻塞（活动 run / 未结委派 / 资源责任）按领域文案展示。 */
function CrewArchiveSection({
  projectId,
  chatId,
  onArchived,
}: {
  projectId: string;
  chatId: string;
  onArchived: () => void;
}) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<AppError | null>(null);

  async function archive() {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      const result = await archiveCrewFn({ data: { chatId } });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setConfirming(false);
      onArchived();
      await router.navigate({
        to: "/projects/$projectId/chats",
        params: { projectId },
        search: (previous) => previous,
      });
    } catch (cause) {
      setError(toAppError(cause, newId(ID_PREFIXES.request)));
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="space-y-3 border-t border-border pt-4">
      <h3 className="text-xs font-medium">归档 Crew</h3>
      {!confirming ? (
        <div className="flex items-center justify-between gap-3">
          <p className="text-[11px] leading-6 text-muted-foreground">
            归档后这条 Crew 不再出现在聊天列表，也不再接收新消息；历史消息保留。
          </p>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="crew-archive"
            data-governance-action="crew_archive"
            className="shrink-0"
            onClick={() => {
              setError(null);
              setConfirming(true);
            }}
          >
            归档 Crew
          </Button>
        </div>
      ) : (
        <div
          data-testid="crew-archive-confirm-panel"
          className="space-y-3 rounded-control border border-border bg-secondary/30 p-3"
        >
          <p className="text-[11px] leading-6 text-muted-foreground">
            确认归档这个 Crew？归档后不再出现在聊天列表，也不再接收新消息；历史消息保留。
          </p>
          {error && <ChatErrorNotice error={error} testId="crew-archive-error" />}
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="crew-archive-cancel"
              disabled={pending}
              onClick={() => {
                setConfirming(false);
                setError(null);
              }}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="crew-archive-confirm"
              loading={pending}
              onClick={() => void archive()}
            >
              归档
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

function MemberIdentity({
  name,
  profile,
  chat,
  error,
}: {
  name: string;
  profile?: AgentProfile;
  chat: { id: string; projectId: string };
  error?: AppError;
}) {
  return (
    <div data-testid="chat-inspector-identity" className="space-y-2">
      {error && <ChatErrorNotice error={error} testId="inspector-profile-error" />}
      <div className="flex items-center gap-2.5">
        <ChatAvatar name={name} />
        <div className="min-w-0 flex-1">
          <strong
            data-testid="inspector-agent-name"
            className="block truncate text-xs font-semibold"
          >
            {name}
          </strong>
          {profile?.jobTitle && (
            <p
              data-testid="inspector-agent-job-title"
              className="mt-0.5 text-[10px] text-muted-foreground"
            >
              {profile.jobTitle}
            </p>
          )}
        </div>
        {profile && (
          <Link
            to="/agents/$agentProfileId"
            params={{ agentProfileId: profile.id }}
            search={agentDetailFromChat(chat)}
            data-testid="inspector-agent-profile-link"
            className="shrink-0 text-[10px] text-foreground underline decoration-input underline-offset-3 hover:decoration-foreground"
          >
            profile
          </Link>
        )}
      </div>
      <p
        data-testid="inspector-agent-persona"
        className="text-[11px] leading-6 break-words whitespace-pre-wrap"
      >
        {profile?.persona || "（空）"}
      </p>
    </div>
  );
}

/** 复制对话 ID：localhost 是安全上下文，点击本身是用户手势，因此只走 clipboard API。 */
function CopyChatIdButton({ chatId }: { chatId: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  async function copy() {
    try {
      await navigator.clipboard.writeText(chatId);
      setState("copied");
    } catch {
      setState("failed");
    }
    // 复制态是一次反馈，不是持久状态：过一会儿回到按钮本来的名字。
    setTimeout(() => setState("idle"), 1600);
  }
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="-ml-2 px-2 text-[10px] text-muted-foreground hover:text-foreground"
      data-testid="inspector-copy-chat-id"
      data-chat-id={chatId}
      data-copy-state={state}
      onClick={() => void copy()}
    >
      {state === "copied" ? "已复制" : state === "failed" ? "复制失败" : "复制 Chat ID"}
    </Button>
  );
}
