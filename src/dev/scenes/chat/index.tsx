import { useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { ThemeToggle } from "@/components/layout/theme-toggle";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { PageFrame } from "@/components/layout/page-frame";
import { ChatEmptyState, ChatListPanel, chatListName } from "@/components/chat/chat-list";
import { ChatThread } from "@/components/chat/chat-thread";
import { ChatTitleEditor } from "@/components/chat/chat-title-editor";
import { ChatDraftProvider, useChatDraft } from "@/components/chat/chat-drafts";
import { MessageComposer } from "@/components/chat/message-composer";
import { MessageList } from "@/components/chat/message-list";
import { LEASE_TIMEOUT_SENDER_ID } from "@/components/chat/lease-timeout-message";
import { isRunActive, runStatusLabel, RunStatusPanel } from "@/components/chat/run-status";
import { useReplyStreamOverlay } from "@/components/chat/reply-stream-host";
import { ChatInspector } from "@/components/info-hub/chat-inspector";
import { ChatWorkspace } from "@/components/layout/chat-workspace";
import type { ChatAgent } from "@/components/chat/chat-loader";
import { createChatUnreadTracker } from "@/components/chat/chat-unread-tracker";
import { ToastHost, useToast } from "@/components/ui/toast";
import { showChatNotification } from "@/lib/browser-notifications";
import type { ChatUnreadItem } from "../../../contracts/chat-read";
import { demoProfiles as profiles, demoHumanName as HUMAN } from "../management/fixtures";
import { demoMachineDetails } from "../machine/fixtures";
import {
  demoEscrowAgentNames,
  demoEscrowSceneLeases,
  demoEscrowTargets,
  demoExecutions,
  demoHolderNames,
} from "../machine/lease-fixtures";
import type { ChatMachineFacts } from "@/components/info-hub/chat-inspector";
import type { AgentRun, ChatRunState, RunActivity } from "../../../contracts/agent-run";
import type { AgentInstance, Chat, ChatMember, Message } from "../../../contracts/chat";
import type { ChatInfoView, TurnStartContext } from "../../../contracts/info-hub";
import type { AppError } from "../../../contracts/result";
import { ArrowLeftIcon, MessageSquareIcon } from "lucide-react";
import { ID_PREFIXES, newId } from "@/contracts/ids";

/** 场景数据全部是虚构样例；正式模块不导入本目录。 */
const PROJECT_ID = "prj_11111111";

function chat(id: string, title: string, updatedAt: string): Chat {
  return {
    id,
    projectId: PROJECT_ID,
    kind: "dm",
    crewEpoch: 0,
    title,
    owner: { kind: "human", id: "usr_demo" },
    governanceRevision: 0,
    createdBy: "usr_demo",
    createdAt: "2026-06-18T02:00:00.000Z",
    updatedAt,
  };
}

const CANONICAL_CHAT_ID = "cnv_44444444";

const chats: Chat[] = [
  chat(CANONICAL_CHAT_ID, "仓库首页架构评审", "2026-06-18T02:28:00.000Z"),
  {
    ...chat(
      demoEscrowTargets.group.chatId,
      demoEscrowTargets.group.title,
      "2026-06-17T10:12:00.000Z",
    ),
    kind: "crew",
    leadProfileId: profiles[1]!.id,
  },
];

const chatAgents: ChatAgent[] = chats.map((item, index) => ({
  chatId: item.id,
  agentProfileId: profiles[index]!.id,
}));

/** dev scene 的未读 fixture：列表一进来就有可见角标，不必真的等服务端有未读。 */
const demoUnread: ChatUnreadItem[] = [
  {
    chatId: chats[1]!.id,
    unreadCount: 2,
    lastMessage: {
      id: "msg_demo_unread_1",
      senderLabel: profiles[1]!.name,
      preview: "评审意见已经整理好了，方便的时候看一下。",
      createdAt: "2026-06-18T02:30:00.000Z",
    },
  },
];

const demoInstances: AgentInstance[] = [
  {
    id: "ins_aaaaaaaa",
    agentProfileId: profiles[0]!.id,
    chatId: "cnv_44444444",
    projectId: PROJECT_ID,
    createdAt: "2026-06-18T02:00:00.000Z",
    updatedAt: "2026-06-18T02:00:00.000Z",
  },
];

const members: ChatMember[] = [
  {
    chatId: chats[0]!.id,
    memberKind: "human",
    memberId: "usr_demo",
    addedAt: "2026-06-18T02:00:00.000Z",
  },
  {
    chatId: chats[0]!.id,
    memberKind: "agent",
    memberId: profiles[0]!.id,
    addedAt: "2026-06-18T02:00:00.000Z",
  },
];

/** 演示用 @ 候选：成员展示名来自同一批 fixture，多几个名字才看得出过滤。 */
const mentionMembers = [
  { memberId: "usr_demo", name: HUMAN },
  ...profiles.map((profile) => ({ memberId: profile.id, name: profile.name })),
];

const messages: Message[] = [
  {
    id: "msg_66666666",
    attachments: [],
    attachmentSpans: [],
    chatId: chats[0]!.id,
    senderKind: "human",
    senderId: "usr_demo",
    body: "仓库首页的分析入口应该怎么记录分析依据？我希望以后能知道结论来自哪个 commit。",
    createdAt: "2026-06-18T02:24:00.000Z",
    skills: [],
    mentions: [],
  },
  {
    id: "msg_77777777",
    attachments: [],
    attachmentSpans: [],
    chatId: chats[0]!.id,
    senderKind: "agent",
    senderId: profiles[0]!.id,
    body: "建议把分析依据绑定到每次 run，而不是只写进首页文案。首页可以展示最新结论，但不应该成为证据的唯一存放位置。",
    createdAt: "2026-06-18T02:26:00.000Z",
    skills: [],
    mentions: [],
  },
  {
    id: "msg_88888888",
    attachments: [],
    attachmentSpans: [],
    chatId: chats[0]!.id,
    senderKind: "agent",
    senderId: profiles[0]!.id,
    body: "取舍是：保存快照引用，不复制整个仓库。",
    createdAt: "2026-06-18T02:28:00.000Z",
    skills: [],
    mentions: [],
  },
  {
    // 点名样例：连续 chip、多个 chip、行尾 chip、行首 chip，以及没被点名的普通 @。
    id: "msg_99999999",
    attachments: [],
    attachmentSpans: [],
    chatId: chats[0]!.id,
    senderKind: "human",
    senderId: "usr_demo",
    body: "评审顺序：@林澈@Amenda 先看首页信息层级，再由 @Repo 分析员 核对证据链。\n@前端审阅 麻烦确认 390 宽下不会挤成两行；邮箱 hi@example.com 只是普通文字。",
    createdAt: "2026-06-18T02:30:00.000Z",
    skills: [],
    mentions: [
      { memberKind: "human", memberId: "usr_demo", start: 5, end: 8 },
      { memberKind: "agent", memberId: profiles[0]!.id, start: 8, end: 15 },
      { memberKind: "agent", memberId: profiles[1]!.id, start: 28, end: 37 },
      { memberKind: "agent", memberId: profiles[2]!.id, start: 45, end: 50 },
    ],
  },
  {
    id: "msg_aaaaaaaa",
    attachments: [],
    attachmentSpans: [],
    chatId: chats[0]!.id,
    senderKind: "agent",
    senderId: profiles[0]!.id,
    body: "行尾与换行分开验：先说结论 @Amenda\n@Repo 分析员 接着补证据，最后 @林澈",
    createdAt: "2026-06-18T02:31:00.000Z",
    skills: [],
    mentions: [
      { memberKind: "agent", memberId: profiles[0]!.id, start: 14, end: 21 },
      { memberKind: "agent", memberId: profiles[1]!.id, start: 22, end: 31 },
      { memberKind: "human", memberId: "usr_demo", start: 41, end: 44 },
    ],
  },
  {
    // HTML 样例：行内标签走白名单清洗，围栏里的完整文档进沙箱 iframe。
    id: "msg_cccccccc",
    attachments: [],
    attachmentSpans: [],
    chatId: chats[0]!.id,
    senderKind: "agent",
    senderId: profiles[0]!.id,
    body: [
      '行内 HTML 只留白名单标签：<b>加粗</b>、<i>斜体</i>，<script>alert("不该执行")</script> 与 <img src="x" onerror="alert(1)"> 都落不下来。',
      "",
      "```html",
      "<!doctype html>",
      "<html><head><style>body{font:14px/1.5 system-ui;margin:12px}table{border-collapse:collapse}th,td{border:1px solid #cbd5e1;padding:4px 8px;text-align:left}</style></head>",
      "<body><h3>沙箱文档</h3><p>这段在 iframe 里渲染，高度随内容上报给父页面。</p>",
      "<table><thead><tr><th>步骤</th><th>耗时</th></tr></thead><tbody>",
      "<tr><td>构建</td><td>12s</td></tr><tr><td>单元测试</td><td>48s</td></tr><tr><td>浏览器检查</td><td>21s</td></tr><tr><td>打包</td><td>6s</td></tr></tbody></table>",
      "<p>表格和标题都在沙箱内，父页面只拿到一个高度数字。</p></body></html>",
      "```",
    ].join("\n"),
    createdAt: "2026-06-18T02:30:00.000Z",
    skills: [],
    mentions: [],
  },
  {
    // I-P8b 挂靠超时提醒：直接写库（不触发唤醒），落在挂靠所在的 Group chat。
    id: "msg_bbbbbbbb",
    attachments: [],
    attachmentSpans: [],
    chatId: chats[1]!.id,
    senderKind: "agent",
    senderId: LEASE_TIMEOUT_SENDER_ID,
    body: "【挂靠超时】重构搭档 要用 Machine「工作室 Mac mini」，它的租约挂在对话《发布协作组》（les_44444444）的挂靠里已经超过 30 分钟。\n请处理：是让 重构搭档 归还（撤销挂靠或强制收回），还是继续占用（领取这个挂靠）。在你处理之前，租约占用与权限保持不变。\n（这是提醒消息，不触发唤醒；这条挂靠不会再升级，请自行决定是否处理。）",
    createdAt: "2026-06-18T02:32:00.000Z",
    skills: [],
    mentions: [],
  },
];

const scenarioRun: AgentRun = {
  id: "run_99999999",
  side: "working",
  instanceId: "ins_demo",
  chatId: chats[0]!.id,
  projectId: PROJECT_ID,
  requestId: "req_sm_demo",
  status: "running",
  queuedAt: "2026-06-18T02:28:00.000Z",
  startedAt: "2026-06-18T02:28:01.000Z",
  sessionId: "ses_demo",
};

const scenarioRunInputs = [
  {
    runId: scenarioRun.id,
    messageId: messages[0]!.id,
    disposition: "pending" as const,
  },
];

const scenarioActivity: RunActivity = {
  current: {
    id: "call_demo_4",
    kind: "bash",
    label: "Bash 命令",
    detail: "pnpm test",
    toolName: "bash",
    startedAt: "2026-06-18T02:28:20.000Z",
    status: "running",
  },
  entries: [
    {
      id: "call_demo_4",
      kind: "bash",
      label: "Bash 命令",
      detail: "pnpm test",
      toolName: "bash",
      startedAt: "2026-06-18T02:28:20.000Z",
      status: "running",
    },
    {
      id: "call_demo_3",
      kind: "file",
      label: "编辑文件",
      detail: "src/components/chat/run-activity.tsx",
      toolName: "edit",
      startedAt: "2026-06-18T02:28:12.000Z",
      finishedAt: "2026-06-18T02:28:19.000Z",
      status: "done",
      durationMs: 7000,
    },
    {
      id: "call_demo_2",
      kind: "file",
      label: "读取文件",
      detail: "src/contracts/agent-run.ts",
      toolName: "read",
      startedAt: "2026-06-18T02:28:08.000Z",
      finishedAt: "2026-06-18T02:28:10.000Z",
      status: "done",
      durationMs: 2000,
    },
    {
      id: "call_demo_1",
      kind: "mcp",
      label: "MCP 调用",
      detail: "sentry · list_issues · is:unresolved",
      toolName: "mcp__sentry__list_issues",
      startedAt: "2026-06-18T02:28:02.000Z",
      finishedAt: "2026-06-18T02:28:07.000Z",
      status: "error",
      durationMs: 5000,
    },
  ],
  updatedAt: "2026-06-18T02:28:20.000Z",
};

const scenarioSecondRun: AgentRun = {
  ...scenarioRun,
  id: "run_88888888",
  instanceId: "ins_demo_b",
  queuedAt: "2026-06-18T02:28:05.000Z",
  startedAt: "2026-06-18T02:28:06.000Z",
  sessionId: "ses_demo_b",
};

const scenarioSecondActivity: RunActivity = {
  current: {
    id: "call_demo_b1",
    kind: "search",
    label: "搜索内容",
    detail: "runStatusLabel",
    toolName: "ffgrep",
    startedAt: "2026-06-18T02:28:24.000Z",
    status: "running",
  },
  entries: [
    {
      id: "call_demo_b1",
      kind: "search",
      label: "搜索内容",
      detail: "runStatusLabel",
      toolName: "ffgrep",
      startedAt: "2026-06-18T02:28:24.000Z",
      status: "running",
    },
    {
      id: "call_demo_b2",
      kind: "file",
      label: "读取文件",
      detail: "src/components/chat/chat-thread.tsx",
      toolName: "read",
      startedAt: "2026-06-18T02:28:18.000Z",
      finishedAt: "2026-06-18T02:28:20.000Z",
      status: "done",
      durationMs: 2000,
    },
  ],
  updatedAt: "2026-06-18T02:28:24.000Z",
};

const scenarioRunState: Record<string, ChatRunState> = {
  idle: { enabled: true, active: [], latest: null, inputs: [] },
  running: {
    enabled: true,
    active: [{ ...scenarioRun, activity: scenarioActivity }],
    latest: scenarioRun,
    inputs: scenarioRunInputs,
  },
  group: {
    enabled: true,
    active: [
      { ...scenarioRun, activity: scenarioActivity },
      { ...scenarioSecondRun, activity: scenarioSecondActivity },
    ],
    latest: scenarioSecondRun,
    inputs: [],
  },
  failed: {
    enabled: true,
    active: [],
    latest: {
      ...scenarioRun,
      requestId: "req_sm_demo_failed",
      status: "failed",
      settledAt: "2026-06-18T02:28:30.000Z",
      errorCode: "UPSTREAM_TIMEOUT",
      errorMessage: "上游响应超时，已保留本轮消息与仓库快照。",
    },
    inputs: [],
  },
  disabled: { enabled: false, active: [], latest: null, inputs: [] },
};

function demoError(
  code: Exclude<AppError["code"], "project_member_removal_blocked">,
  message: string,
): AppError {
  return { code, message, requestId: "req_demo_0000" };
}

/** Chat 与 Machine 详情共用同一份租约与执行样例；挂靠目标与指定 Agent 名称也复用同一份演示数据。 */
const demoMachineFacts: ChatMachineFacts = {
  projectId: PROJECT_ID,
  machines: demoMachineDetails,
  leases: demoEscrowSceneLeases,
  executions: demoExecutions,
  holderNames: demoHolderNames,
  chatNames: {
    [demoEscrowTargets.group.chatId]: demoEscrowTargets.group.title,
    [demoEscrowTargets.channel.chatId]: demoEscrowTargets.channel.title,
    [demoEscrowTargets.dm.chatId]: demoEscrowTargets.dm.title,
  },
  chatKinds: {
    [demoEscrowTargets.group.chatId]: demoEscrowTargets.group.kind,
    [demoEscrowTargets.channel.chatId]: demoEscrowTargets.channel.kind,
    [demoEscrowTargets.dm.chatId]: demoEscrowTargets.dm.kind,
  },
  agentNames: demoEscrowAgentNames,
};

const infoView: ChatInfoView = {
  tasks: { available: true, items: [] },
  chatId: chats[0]!.id,
  projectId: PROJECT_ID,
  kind: "dm",
  archived: false,
  members: [
    { memberKind: "human", memberId: "usr_demo", displayName: HUMAN },
    {
      memberKind: "agent",
      memberId: profiles[0]!.id,
      displayName: profiles[0]!.name,
      status: "idle",
      error: null,
    },
  ],
  owner: { kind: "human", id: "usr_demo" },
  instances: [
    {
      instanceId: "ins_aaaaaaaa",
      agentProfileId: profiles[0]!.id,
      profileName: profiles[0]!.name,
      leases: [],
    },
  ],
  messages: { count: messages.length, latestAt: messages[2]!.createdAt },
  runs: {
    available: true,
    hostEnabled: true,
    active: [],
    recent: [
      {
        runId: "run_99999999",
        chatId: chats[0]!.id,
        instanceId: "ins_aaaaaaaa",
        agentProfileId: profiles[0]!.id,
        status: "completed",
        queuedAt: "2026-06-18T02:28:00.000Z",
        startedAt: "2026-06-18T02:28:01.000Z",
        settledAt: "2026-06-18T02:28:30.000Z",
        requestId: "req_sm_demo",
        pendingInputs: 0,
      },
    ],
  },
};

const turnStart: TurnStartContext = {
  schemaVersion: 1,
  runId: "run_aaaaaaaa",
  capturedAt: "2026-06-18T02:28:00.000Z",
  basisRevision: "demo-snapshot-1",
  serializedText: "Demo turn context",
  contentHash: "bce9baafc87a7b907e4e0dcd03f70e35f08f7bb6218e83279a1b56bb6f7d1488",
  deliveryState: "prepared",
  submittedAt: null,
  failureCode: null,
  truncated: false,
  omittedCounts: { members: 0, runs: 0, tasks: 0, leases: 0, pendingLeaseRequests: 0 },
  projectName: "Mio",
  chatTitle: "项目协作",
  chatKind: "dm",
  chatArchived: false,
  owner: infoView.owner,
  members: infoView.members,
  status: "running",
  heldMachines: [],
  pendingLeaseRequests: [],
  taskCounts: { proposed: 0, assigned: 0, finished: 0, canceled: 0 },
  projectSummary: { agentCount: 1, chatCount: 2, machineCount: 0 },
  chatRuns: [
    {
      runId: "run_aaaaaaaa",
      chatId: chats[0]!.id,
      instanceId: "ins_aaaaaaaa",
      agentProfileId: profiles[0]!.id,
      status: "running",
      isSelf: true,
    },
  ],
  tasks: [],
  projectId: PROJECT_ID,
  chatId: chats[0]!.id,
  instanceId: "ins_aaaaaaaa",
  agentProfileId: profiles[0]!.id,
  profileName: profiles[0]!.name,
  hostEnabled: true,
  workspace: null,
  activeRun: {
    runId: "run_aaaaaaaa",
    status: "running",
    pendingInputs: 0,
  },
  injectedIntoPrompt: false,
};

function workspaceFixture(chat: Chat, currentMessages: Message[]) {
  const first = chat.id === chats[0]!.id;
  const profile = profiles[first ? 0 : 1]!;
  const instance: AgentInstance = {
    ...demoInstances[0]!,
    id: first ? demoInstances[0]!.id : "ins_bbbbbbbb",
    chatId: chat.id,
    agentProfileId: profile.id,
  };
  const chatMembers = members.map((member) => ({
    ...member,
    chatId: chat.id,
    memberId: member.memberKind === "agent" ? instance.id : member.memberId,
  }));
  const threadMessages = currentMessages.map((message) => ({
    ...message,
    chatId: chat.id,
    senderId: message.senderKind === "agent" ? instance.id : message.senderId,
  }));
  const state: ChatRunState = first
    ? {
        enabled: true,
        active: [],
        latest: {
          ...scenarioRun,
          chatId: chat.id,
          instanceId: instance.id,
          status: "completed",
          settledAt: "2026-06-18T02:28:30.000Z",
        },
        inputs: [],
      }
    : scenarioRunState.idle!;
  const info: ChatInfoView = {
    ...infoView,
    chatId: chat.id,
    members: chatMembers.map((member) =>
      member.memberKind === "human"
        ? { memberKind: "human", memberId: member.memberId, displayName: HUMAN }
        : {
            memberKind: "agent",
            memberId: profile.id,
            displayName: profile.name,
            status: "idle",
            error: null,
          },
    ),
    instances: [
      {
        instanceId: instance.id,
        agentProfileId: profile.id,
        profileName: profile.name,
        leases: [],
      },
    ],
    messages: { count: threadMessages.length, latestAt: threadMessages.at(-1)?.createdAt },
    runs: first ? infoView.runs : { ...infoView.runs, active: [], recent: [] },
  };
  const context: TurnStartContext = {
    ...turnStart,
    chatId: chat.id,
    instanceId: instance.id,
    agentProfileId: profile.id,
    profileName: profile.name,
    members: info.members,
    owner: info.owner,
    chatRuns: turnStart.chatRuns.map((run) => ({
      ...run,
      chatId: chat.id,
      instanceId: instance.id,
      agentProfileId: profile.id,
    })),
  };
  return {
    profile,
    members: chatMembers,
    instances: [instance],
    messages: threadMessages,
    state,
    info,
    context,
  };
}

function Frame({ title, note, children }: { title: string; note: string; children: ReactNode }) {
  return (
    <PageFrame
      title={title}
      description={note}
      back={
        <a href="./" className="inline-flex min-h-6 items-center gap-2 text-foreground">
          <Icon as={ArrowLeftIcon} />
          开发演示入口
        </a>
      }
      actions={<ThemeToggle />}
      testId="chat-scene"
    >
      {children}
    </PageFrame>
  );
}

const replyCases = ["长回复", "短回复", "工具更新", "仅回复"] as const;
const demoReply = [
  "我正在核对工作记录里的工具调用顺序。先查运行中的记录，再对照结束后保存的内容。",
  "### 工具调用顺序",
  "1. 读取运行记录，确认每条活动的开始时间。\n2. 核对编辑文件时保存的路径。\n3. 通过 Sentry 查询未解决的问题。\n4. 运行测试，检查记录的显示顺序。",
  "工作记录把最近的活动排在最上面。按时间还原后，能看出读取文件发生在编辑之前。",
  "我又核对了两处文件名，确认界面引用的字段和服务端返回的字段一致。",
  "### 检查测试输出",
  "命令行里能看到这轮运行的标识。我会用它找到对应的测试报告，避免把上一轮的结果算进来。",
  "我会先检查活动列表的排序，再看刷新页面之后能否找回同一条记录。",
  "如果有新活动到达，还要确认展开的回复仍然排在工具条目上面。",
  "测试还覆盖了一次只返回文字的运行。没有工具调用时，计数应该保持为零。",
  "我把这条记录在两个窗口里分别打开，再把其中一个窗口缩窄，检查长句折行后能否读到结尾。",
  "最后还要比较运行前后的正文。两份记录里的换行和段落顺序应当一致。",
  "### 查询结果",
  "这次一共找到四条工具活动。文件读取和编辑都已完成。",
  "Sentry 的请求失败了，测试命令还在运行。\n我检查了请求里的筛选条件。项目名和时间范围都正确。\n日志显示连接在返回结果前断开了。\n我会重试这次查询，再核对未解决的问题。\n等测试结束后，我会把两项结果一起发给你。",
].join("\n\n");

/** 消息区与输入区的演示：状态切换只改本地样例，不调用任何服务。 */
function MessagesScene() {
  const [scene, setScene] = useState<
    "idle" | "running" | "stream" | "group" | "failed" | "disabled"
  >("running");
  const [draft, setDraft] = useState("");
  const [sent, setSent] = useState<Message[]>([]);
  const [stoppedAt, setStoppedAt] = useState<string | null>(null);
  const [stoppedRuns, setStoppedRuns] = useState<string[]>([]);
  const [reply, setReply] = useState<(typeof replyCases)[number]>("长回复");
  const streamActivity: RunActivity = {
    ...scenarioActivity,
    ...(reply === "仅回复" && { entries: [], current: null }),
    latestKind: reply === "工具更新" ? "activity" : "response_stream",
    responseStream: {
      text: reply === "短回复" ? "已读完运行记录。\n正在跑测试。" : demoReply,
      updatedAt: scenarioActivity.updatedAt,
    },
  };
  const visibleMessages = [...messages, ...sent];
  const base = scenarioRunState[scene === "stream" ? "running" : scene]!;
  const state: ChatRunState = stoppedAt
    ? {
        enabled: true,
        active: [],
        latest: { ...scenarioRun, status: "aborted", settledAt: stoppedAt },
        inputs: scenarioRunState.running!.inputs,
      }
    : {
        ...base,
        active: base.active
          .filter((row) => !stoppedRuns.includes(row.id))
          .map((row) => (scene === "stream" ? { ...row, activity: streamActivity } : row)),
      };
  const agentNames =
    scene === "group"
      ? new Map([
          [scenarioRun.instanceId, profiles[0]!.name],
          [scenarioSecondRun.instanceId, profiles[1]!.name],
        ])
      : undefined;
  const { openReplyStream, replyDialog } = useReplyStreamOverlay({
    chatId: chats[0]!.id,
    messages: { ok: true, data: visibleMessages, requestId: "req_demo" },
    runState: { ok: true, data: state, requestId: "req_demo" },
    loadRun: null,
  });
  return (
    <Frame
      title="消息与输入"
      note="消息层级、追加语义、运行状态与未投递输入。全部为演示样例，提交只在本地回显。"
    >
      <div className="mb-5 flex flex-wrap gap-2">
        {(["idle", "running", "stream", "group", "failed", "disabled"] as const).map((value) => (
          <Button
            key={value}
            variant={scene === value ? "default" : "secondary"}
            size="sm"
            onClick={() => {
              setScene(value);
              setStoppedAt(null);
              setStoppedRuns([]);
            }}
          >
            {value}
          </Button>
        ))}
      </div>
      {scene === "stream" && (
        <div className="mb-4 flex flex-wrap gap-2">
          {replyCases.map((value) => (
            <Button
              key={value}
              size="sm"
              variant={reply === value ? "default" : "secondary"}
              onClick={() => setReply(value)}
            >
              {value}
            </Button>
          ))}
        </div>
      )}
      <div className="rounded-container border border-border bg-background p-5">
        <MessageList
          projectId={PROJECT_ID}
          messages={visibleMessages}
          profile={{ ok: true, data: profiles[0]!, requestId: "req_demo" }}
          humanName={HUMAN}
        />
        <RunStatusPanel
          state={state}
          messages={visibleMessages}
          onRestoreDraft={setDraft}
          chatKind={scene === "group" ? "crew" : "dm"}
          agentNames={agentNames}
          onStopRun={(runId) => setStoppedRuns((ids) => [...ids, runId])}
          onOpenReplyStream={openReplyStream}
        />
        {replyDialog}
        <div className="mt-5">
          <MessageComposer
            agentName={profiles[0]!.name}
            members={mentionMembers}
            draft={draft}
            onDraftChange={setDraft}
            onSubmit={() => {
              if (!draft.trim()) return;
              const message: Message = {
                id: newId(ID_PREFIXES.message),
                attachments: [],
                attachmentSpans: [],
                chatId: chats[0]!.id,
                senderKind: "human",
                senderId: "usr_demo",
                body: draft,
                createdAt: new Date().toISOString(),
                skills: [],
                mentions: [],
              };
              setSent((all) => [...all, message]);
              setDraft("");
            }}
            pending={false}
            error={null}
            fieldErrors={{}}
            runActive={isRunActive(state)}
            runStatusLabel={runStatusLabel(state)}
            stopping={false}
            stopError={null}
            onStop={scene === "group" ? undefined : () => setStoppedAt(new Date().toISOString())}
          />
        </div>
        {sent.length > 0 && (
          <p
            role="status"
            data-testid="chat-scene-sent"
            className="mt-2 text-xs text-muted-foreground"
          >
            演示：已回显 {sent.length} 条消息。
          </p>
        )}
      </div>
    </Frame>
  );
}

/** 错误与空态的独立场景，便于在演示里复现失败呈现。 */
function StatesScene() {
  return (
    <Frame
      title="错误与空态"
      note="列表空、搜索无结果、加载失败与 Chat 读取失败分别呈现，不互相代替。"
    >
      <div className="space-y-8">
        <section>
          <h2 className="mb-3 text-sm font-medium">列表空态</h2>
          <div className="h-64 overflow-hidden rounded-container border border-border bg-secondary">
            <ChatListPanel projectId={PROJECT_ID} chats={[]} chatAgents={[]} profiles={profiles} />
          </div>
        </section>
        <section>
          <h2 className="mb-3 text-sm font-medium">选中态与搜索栏</h2>
          <div className="h-64 overflow-hidden rounded-container border border-border bg-secondary">
            <ChatListPanel
              projectId={PROJECT_ID}
              chats={chats}
              chatAgents={chatAgents}
              profiles={profiles}
              selectedChatId={chats[1]!.id}
            />
            <p className="mt-2 px-3 text-[11px] text-muted-foreground">
              搜索无结果由搜索框自身呈现，不会替换整个列表。
            </p>
          </div>
        </section>
        <section>
          <h2 className="mb-3 text-sm font-medium">列表错误</h2>
          <div className="h-48 overflow-y-auto rounded-container border border-border bg-secondary p-3">
            <ChatListPanel projectId={PROJECT_ID} chats={[]} chatAgents={[]} profiles={profiles} />
            <p className="mt-3 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              chats-error 由路由在列表上方呈现，不替换列表本身。
            </p>
          </div>
        </section>
        <section>
          <h2 className="mb-3 text-sm font-medium">消息读取失败</h2>
          <div className="rounded-container border border-border bg-background p-5">
            <ChatEmptyState
              title="这条 Chat 不存在"
              body="请从左侧选择已有对话，或创建新的对话。"
            />
          </div>
        </section>
      </div>
    </Frame>
  );
}

/**
 * 演示用的对话线程：同一份 ChatThread，回调只在本地回显。
 * 草稿按 Chat 分开保存，另一条 Chat 的输入不会串到这条。
 */
function DemoThread({
  chat,
  fixture,
  inspectorOpen,
  onToggleInspector,
  onSend,
  onRename,
  unreadCount,
  onReadThrough,
}: {
  chat: Chat;
  fixture: ReturnType<typeof workspaceFixture>;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onSend: (body: string) => void;
  /** 演示用重命名：只改本地 fixture，写库走的仍是同一条正式 server function。 */
  onRename: (title: string | undefined) => void;
  unreadCount: number;
  onReadThrough: (messageId: string) => void;
}) {
  const [draft, setDraft] = useChatDraft(chat.id);
  return (
    <ChatThread
      back={
        <Link
          to="/projects/$projectId/chats"
          params={{ projectId: chat.projectId }}
          aria-label="返回 Chat 列表"
          data-testid="back-to-chats"
          className="hidden size-8.5 shrink-0 place-items-center rounded-control border border-transparent text-foreground hover:border-input max-desktop:grid max-desktop:size-11"
        >
          <Icon as={ArrowLeftIcon} />
        </Link>
      }

      chat={chat}
      agentName={fixture.profile.name}
      members={fixture.info.members.map((member) => ({
        memberId: member.memberId,
        name: member.displayName,
      }))}
      profile={{ ok: true, data: fixture.profile, requestId: "req_demo" }}
      humanName={HUMAN}
      messages={{ ok: true, data: fixture.messages, requestId: "req_demo" }}
      runState={{ ok: true, data: fixture.state, requestId: "req_demo" }}
      inspectorOpen={inspectorOpen}
      onToggleInspector={onToggleInspector}
      draft={draft}
      onDraftChange={setDraft}
      onSend={() => {
        if (!draft.trim()) return;
        onSend(draft);
        setDraft("");
      }}
      sendPending={false}
      sendError={null}
      fieldErrors={{}}
      onStop={() => undefined}
      stopPending={false}
      stopError={null}
      onRestoreDraft={setDraft}
      unreadCount={unreadCount}
      onReadThrough={onReadThrough}
      titleEditor={
        <ChatTitleEditor
          chat={chat}
          currentName={fixture.profile.name}
          submit={async (title) => {
            onRename(title);
            return { ok: true, data: { ...chat, title }, requestId: "req_demo" };
          }}
          restore={async () => {
            onRename(undefined);
            const { title: _title, ...rest } = chat;
            return { ok: true, data: rest, requestId: "req_demo" };
          }}
          onChanged={() => undefined}
        />
      }
    />
  );
}

/**
 * 三栏工作区：选中对话与 inspector 都由路由 pathname / search 决定，
 * 列表链接、返回与 `?info=1` 走真实导航，与正式路由同一套语义。
 * 数据仍是 fixture；草稿与模拟消息按 Chat 隔离，模拟提交只在当前场景内回显。
 */
function WorkspaceScene() {
  const { projectId, chatId } = useParams({ strict: false }) as {
    projectId?: string;
    chatId?: string;
  };
  const search = useSearch({ strict: false }) as { info?: number };
  const navigate = useNavigate();
  const inspector = search.info === 1;
  const [localMessages, setLocalMessages] = useState<Record<string, Message[]>>({
    [chats[0]!.id]: messages,
  });
  const [localTitles, setLocalTitles] = useState<Record<string, string | undefined>>({});
  // 列表默认只有两条对话，撑不满滚动区；这批更早的对话让「未读在可见框外」在场景里可造。
  const [extraChats, setExtraChats] = useState<Chat[]>([]);
  const allChats = [...chats, ...extraChats];
  const selectedChat = allChats.find((item) => item.id === chatId);
  const fixture = selectedChat
    ? workspaceFixture(selectedChat, localMessages[selectedChat.id] ?? [])
    : null;
  const viewChats = allChats
    .map((item) => ({
      ...item,
      ...(item.id in localTitles
        ? localTitles[item.id] === undefined
          ? { title: undefined }
          : { title: localTitles[item.id] }
        : {}),
      updatedAt: localMessages[item.id]?.at(-1)?.createdAt ?? item.updatedAt,
    }))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const toast = useToast();
  const [unread, setUnread] = useState<ChatUnreadItem[]>(demoUnread);
  // 基线在挂载时建好：demoUnread 是「本来就在那里的未读」，进场景不该立刻弹提醒。
  const tracker = useMemo(() => {
    const instance = createChatUnreadTracker();
    instance.seed(demoUnread);
    return instance;
  }, []);
  const names = useMemo(() => new Map(profiles.map((profile) => [profile.id, profile.name])), []);
  const nameFor = (targetChatId: string) => {
    const chat = allChats.find((item) => item.id === targetChatId);
    return chat ? chatListName(chat, chatAgents, names) : "新消息";
  };
  // 追加一条模拟消息：appendToThread 为真时同步进线程（当前打开的对话要走这条路，
  // 真实场景里它的新消息本来就该出现在消息列表里）。
  const deliverMessage = (targetChatId: string, appendToThread: boolean) => {
    const message: Message = {
      id: newId(ID_PREFIXES.message),
      attachments: [],
      attachmentSpans: [],
      chatId: targetChatId,
      senderKind: "agent",
      senderId: profiles[0]!.id,
      body: "这是一条模拟的新消息，用于验证提醒链路。",
      createdAt: new Date().toISOString(),
      skills: [],
      mentions: [],
    };
    if (appendToThread) {
      setLocalMessages((previous) => ({
        ...previous,
        [targetChatId]: [...(previous[targetChatId] ?? []), message],
      }));
    }
    const next: ChatUnreadItem[] = [
      {
        chatId: targetChatId,
        unreadCount: (unread.find((item) => item.chatId === targetChatId)?.unreadCount ?? 0) + 1,
        lastMessage: {
          id: message.id,
          senderLabel: "Agent",
          preview: message.body,
          createdAt: message.createdAt,
        },
      },
      ...unread.filter((item) => item.chatId !== targetChatId),
    ];
    setUnread(next);
    // 走与真实 Provider 同一条 tracker → toast / 浏览器通知路径。
    // activeChatId 命中的对话只走页面内提示与角标，不弹提醒。
    for (const fresh of tracker.next(next, { activeChatId: selectedChat?.id })) {
      const title = nameFor(fresh.chatId);
      const body = fresh.lastMessage?.preview ?? "有新消息";
      toast.show({ title, description: body });
      showChatNotification({ title, body, tag: fresh.chatId });
    }
  };
  const simulateOtherMessage = () => {
    const target = viewChats.find((item) => item.id !== selectedChat?.id) ?? viewChats[0]!;
    deliverMessage(target.id, false);
  };
  const simulateActiveMessage = () => {
    if (selectedChat) deliverMessage(selectedChat.id, true);
  };
  // 默认线程太短，滚不到中间；追加一屏填充消息，让「离开底部」在场景里可测。
  const fillThread = () => {
    if (!selectedChat) return;
    const chatId = selectedChat.id;
    const now = new Date().toISOString();
    setLocalMessages((previous) => ({
      ...previous,
      [chatId]: [
        ...(previous[chatId] ?? []),
        ...Array.from({ length: 20 }, (_, index) => ({
          id: newId(ID_PREFIXES.message),
          attachments: [],
          attachmentSpans: [],
          chatId,
          senderKind: "human" as const,
          senderId: "usr_demo",
          body: `填充消息 ${index + 1}：用来把线程撑长，方便验证滚动与未读。`,
          createdAt: new Date(Date.parse(now) - (20 - index) * 1000).toISOString(),
          skills: [],
          mentions: [],
        })),
      ],
    }));
  };
  // 默认两条对话不够长；追加一批更早的对话，才能验证「滚到列表中部/底部」后的未读提示。
  const fillChatList = () => {
    setExtraChats((previous) => [
      ...previous,
      ...Array.from({ length: 20 }, (_, index) => {
        const order = previous.length + index + 1;
        return chat(
          `cnv_fill_${String(order).padStart(8, "0")}`,
          `更早的对话 ${order}：用来把列表撑到可滚动`,
          new Date(Date.parse("2026-06-16T00:00:00.000Z") - order * 3_600_000).toISOString(),
        );
      }),
    ]);
  };
  // 已读游标推进到当前视口；只有推到该对话最新一条未读时才清掉角标，
  // 只滚到中部时下面还有没看到的未读，不该因为滚动条动了一下就消失。
  const markActiveRead = (messageId: string) => {
    if (!selectedChat) return;
    setUnread((previous) =>
      previous.some((item) => item.chatId === selectedChat.id && item.lastMessage?.id === messageId)
        ? previous.filter((item) => item.chatId !== selectedChat.id)
        : previous,
    );
  };
  const unreadCounts = useMemo(
    () => new Map(unread.map((item) => [item.chatId, item.unreadCount])),
    [unread],
  );
  const openInspector = (next: boolean) => {
    if (!projectId || !chatId) return;
    void navigate({
      to: "/projects/$projectId/chats/$chatId",
      params: { projectId, chatId },
      search: (previous: Record<string, unknown>) => ({
        ...previous,
        info: next ? 1 : undefined,
      }),
      replace: !next,
    });
  };

  return (
    <ChatDraftProvider>
      <ChatWorkspace
        selected={Boolean(selectedChat)}
        list={
          <>
            {/* dev-only 入口：把未读提醒的真实路径做成可点的按钮，便于浏览器验证。 */}
            <div className="shrink-0 space-y-2 border-b border-border px-3 py-2">
              <Button
                data-testid="dev-simulate-message"
                variant="outline"
                size="sm"
                className="w-full"
                onClick={simulateOtherMessage}
              >
                模拟其他对话的新消息
              </Button>
              <Button
                data-testid="dev-simulate-active-message"
                variant="outline"
                size="sm"
                className="w-full"
                onClick={simulateActiveMessage}
              >
                模拟当前对话的新消息
              </Button>
              <Button
                data-testid="dev-fill-thread"
                variant="outline"
                size="sm"
                className="w-full"
                onClick={fillThread}
              >
                撑长当前对话
              </Button>
              <Button
                data-testid="dev-fill-chat-list"
                variant="outline"
                size="sm"
                className="w-full"
                onClick={fillChatList}
              >
                撑长对话列表
              </Button>
            </div>
            <ChatListPanel
              projectId={projectId ?? PROJECT_ID}
              chats={viewChats}
              chatAgents={chatAgents}
              profiles={profiles}
              selectedChatId={selectedChat?.id}
              unreadCounts={unreadCounts}
            />
          </>
        }
        chat={
          selectedChat && fixture ? (
            <DemoThread
              key={selectedChat.id}
              chat={selectedChat}
              fixture={fixture}
              onSend={(body) => {
                const message: Message = {
                  id: newId(ID_PREFIXES.message),
                  attachments: [],
                  attachmentSpans: [],
                  chatId: selectedChat.id,
                  senderKind: "human",
                  senderId: "usr_demo",
                  body,
                  createdAt: new Date().toISOString(),
                  skills: [],
                  mentions: [],
                };
                setLocalMessages((previous) => ({
                  ...previous,
                  [selectedChat.id]: [...(previous[selectedChat.id] ?? []), message],
                }));
              }}
              inspectorOpen={inspector}
              onToggleInspector={() => openInspector(!inspector)}
              unreadCount={unreadCounts.get(selectedChat.id) ?? 0}
              onReadThrough={markActiveRead}
              onRename={(title) =>
                setLocalTitles((previous) => ({ ...previous, [selectedChat.id]: title }))
              }
            />
          ) : (
            <ChatEmptyState
              title="选择一条 Chat"
              body="从左侧选择一条对话，与 Agent 一起推进 Project。"
              action={
                <Link
                  to="/projects/$projectId/chats/$chatId"
                  params={{ projectId: projectId ?? PROJECT_ID, chatId: chats[0]!.id }}
                  search={{ info: 1 }}
                  className="inline-flex min-h-8.5 items-center gap-2 rounded-control bg-primary px-2.75 py-1.5 text-xs font-medium text-primary-foreground"
                >
                  <Icon as={MessageSquareIcon} />
                  打开示例对话
                </Link>
              }
            />
          )
        }
        inspector={
          inspector && selectedChat && fixture ? (
            <ChatInspector
              key={selectedChat.id}
              chat={selectedChat}
              agentName={fixture.profile.name}
              humanName={HUMAN}
              members={{ ok: true, data: fixture.members, requestId: "req_demo" }}
              instances={{ ok: true, data: fixture.instances, requestId: "req_demo" }}
              profile={{ ok: true, data: fixture.profile, requestId: "req_demo" }}
              info={{ ok: true, data: fixture.info, requestId: "req_demo" }}
              turnContext={{
                ok: true,
                data: { kind: "captured", record: fixture.context },
                requestId: "req_demo",
              }}
              machineFacts={demoMachineFacts}
              onClose={() => openInspector(false)}
            />
          ) : undefined
        }
      />
    </ChatDraftProvider>
  );
}

/** Info Hub 的独立场景：正常数据一份，失败数据一份。 */
function InspectorScene() {
  return (
    <Frame title="Info Hub" note="摘要常显，运行事实与 Chat 事实按需展开；诊断字段只折叠不删除。">
      <div className="h-[36rem] overflow-hidden rounded-container border border-border">
        <ChatInspector
          chat={chats[0]!}
          agentName={profiles[0]!.name}
          humanName={HUMAN}
          members={{ ok: true, data: members, requestId: "req_demo" }}
          instances={{ ok: true, data: demoInstances, requestId: "req_demo" }}
          profile={{ ok: true, data: profiles[0]!, requestId: "req_demo" }}
          info={{ ok: true, data: infoView, requestId: "req_demo" }}
          turnContext={{
            ok: true,
            data: { kind: "captured", record: turnStart },
            requestId: "req_demo",
          }}
          machineFacts={demoMachineFacts}
          onClose={() => undefined}
        />
      </div>
      <div className="mt-6 max-w-160">
        <h2 className="mb-3 text-sm font-medium">失败呈现</h2>
        <ChatInspector
          chat={chats[0]!}
          agentName={profiles[0]!.name}
          humanName={HUMAN}
          members={{ ok: true, data: members, requestId: "req_demo" }}
          instances={{ ok: false, error: demoError("internal", "内部错误"), requestId: "req_demo" }}
          profile={null}
          info={{ ok: false, error: demoError("internal", "内部错误"), requestId: "req_demo" }}
          turnContext={{
            ok: false,
            error: demoError("internal", "内部错误"),
            requestId: "req_demo",
          }}
          onClose={() => undefined}
        />
      </div>
    </Frame>
  );
}

const SCENES: Record<string, () => ReactNode> = {
  workspace: WorkspaceScene,
  messages: MessagesScene,
  states: StatesScene,
  inspector: InspectorScene,
};

/**
 * Chat 场景入口：默认渲染三栏工作区，`?scene=` 切换其余场景。
 * 场景复用正式呈现组件，只有数据与回调是演示用的。
 */
export function ChatScenes({ scene }: { scene?: string }) {
  const Scene = SCENES[scene ?? "workspace"] ?? WorkspaceScene;
  // Toast 容器挂在场景入口：列表角标与右下角 toast 要同时可见。
  return (
    <ToastHost>
      <Scene />
    </ToastHost>
  );
}
