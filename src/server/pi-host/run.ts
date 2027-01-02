import {
  acknowledgeDelegationDelivery,
  confirmDelegationDelivery,
  releaseDelegationDelivery,
} from "../../domain/delegation";
import { admitAssistantInput, prepareAssistantSteerContext } from "../../domain/assistant";
import { Effect } from "effect";
import {
  MessageSkillError,
  prepareChatSideMessage,
  preparePiMessage,
  prepareSyntheticPiMessage,
  type PreparedPiMessage,
} from "../message-skills";
import { resolve } from "node:path";
import { and, asc, eq } from "drizzle-orm";
import {
  AgentRunError,
  completeAgentRun,
  firstPendingRunInput,
  getAgentRun,
  markAssistantWorkInputAdmitted,
  markRunInputDelivered,
  pendingRunInputs,
  previousSessionFile,
  recordRunInputDeliveryFailure,
  transitionAgentRun,
  settleAgentRun,
} from "../../domain/agent-run";
import type { queuedRunWork } from "../../domain/agent-run";
import type { ProjectContext } from "../../domain/access";
import { assertProjectAccess, readRunScope } from "../../domain/access";
import { mkdirSync } from "node:fs";
import { getProjectProfile } from "../../domain/project-config";
import {
  prepareRunRepo,
  projectHostWorkspace,
  recordRunRepoBasis,
  RepositoryError,
  usesTargetRepository,
} from "../../domain/repository";
import { admitAutomationInput } from "../../domain/automation-input";
import { admitTaskStartInput } from "../../domain/task-input";
import { recordDiagnostic } from "../diagnostics";
import {
  captureTurnContext,
  prepareTurnContext,
  confirmTurnContext,
} from "../../domain/turn-context";
import { InfoHubError } from "../../domain/info-hub";
import { InfoHubHintChannel } from "../../domain/info-hub-hint";
import { markRunNoticeDelivered, noticeDeliveryText, pendingRunNotices } from "../notices";
import { issueRemoteToolGrant, revokeRemoteToolGrant } from "../remote-agent-gateway";
import { machineRuntimeContext } from "../runtime";
import { PiHostFailure, ensurePiSessionDirectory } from "./process";
import type { PiSessionProcess } from "./process";
import { clearRunActivity, readRunReplyText, recordRunActivity } from "./run-activity";
import { recordPiRequestUsage } from "../../domain/pi-request-usage";
import { resolveSideRuntime } from "./side-runtime";
import { AGENT_SIDE, resolveSideModel } from "../../contracts/agent-execution";
import { chatDisplayTitle } from "../../contracts/chat";
import type { Situation } from "../../contracts/prompt";
import type { ChatSideContext } from "../../contracts/chat-side";
import { getChat } from "../../domain/chat";
import { db, sqlite } from "../../db";
import { agentProfile, chatEffectiveMember, delegation, project } from "../../db/schema";
import {
  hostPiAgentDir,
  piInstanceWorkspacePath,
  projectPiProfileDirectory,
  userPiProviderDirectory,
} from "../../lib/pi-instance-path";
import {
  applySessionSwitch,
  isOrdinaryHumanWakeMessage,
  planRunWakeSession,
} from "../../domain/session-continuity";
import { consumePendingHandoff } from "../../domain/session-pointer";
import type { RunConfigSnapshot } from "../../contracts/agent-run";

export type Work = ReturnType<typeof queuedRunWork>[number];
export type PiHostSignals = { readonly isStopping: () => boolean };
/**
 * 通知按 `notice:<id>` 记账，与消息 id 不冲突。只有 runner 回
 * `input_delivered` 才算送达：它回 `input_rejected` 时通知还在 outbox 里，保持
 * `delivered_at=NULL` 并按 `NOTICE_RETRY_MS` 退避重试（否则通知会被标成「已送达」，
 * 却从没进入这一轮的模型上下文）。
 */
const NOTICE_ID_PREFIX = "notice:";
const NOTICE_RETRY_MS = 1_000;

/** Internal work-side return: model-facing input, never a Human message or public chat row. */
function isAssistantWorkInput(message: { senderKind: string }): boolean {
  return message.senderKind === "assistant_work_input";
}

function isChatSideMessageInput(message: { senderKind: string }): boolean {
  return message.senderKind === "human" || message.senderKind === "assistant_event";
}

/**
 * 从 run 自身的记录认定这次运行的处境。resolver 在 open 边界跑，只信 run、chat 与
 * delegation 行组成的复合事实，不信队列里的选择，也不信调用方声明。
 *
 * - crew 对话里对不上当前 lead 的运行：直接失败，不静默降级成 dm_worker；
 * - delegation 子对话的运行：必须与 delegation 行（childChatId + workerProfileId）对上，
 *   delegationId 也从那一行取。
 */
export function resolveRunSituation(
  runId: string,
  ctx: ProjectContext,
  profile: { id: string; name: string },
): Situation {
  const scope = readRunScope(runId);
  if (!scope) throw new Error("run 身份不存在，拒绝认定运行处境");
  if (scope.side === AGENT_SIDE.chat) return { kind: "assistant" };
  const chat = getChat(scope.chatId, ctx);
  if (chat.kind === "crew") {
    if (chat.leadProfileId !== profile.id)
      throw new Error("Crew 对话的运行身份与当前 lead 不一致，拒绝打开");
    return { kind: "crew_lead", crewName: crewDisplayName(chat) };
  }
  if (chat.kind === "delegation") {
    const row = db.select().from(delegation).where(eq(delegation.childChatId, chat.id)).get();
    if (!row || row.workerProfileId !== profile.id)
      throw new Error("委派运行的 worker 身份与 delegation 行不一致，拒绝打开");
    const lead = db
      .select({ name: agentProfile.name })
      .from(agentProfile)
      .where(eq(agentProfile.id, row.dispatchLeadProfileId))
      .get();
    return {
      kind: "delegation_worker",
      delegationId: row.id,
      ...(lead ? { leadName: lead.name } : {}),
    };
  }
  return { kind: "dm_worker" };
}

/** Crew 展示名走与读模型同一条回落链：标题优先，缺省回落到参与者名字。 */
function crewDisplayName(chat: ReturnType<typeof getChat>): string {
  const names = db
    .select({ name: agentProfile.name })
    .from(agentProfile)
    .innerJoin(
      chatEffectiveMember,
      and(
        eq(chatEffectiveMember.memberKind, "agent"),
        eq(chatEffectiveMember.memberId, agentProfile.id),
      ),
    )
    .where(eq(chatEffectiveMember.chatId, chat.id))
    .orderBy(asc(agentProfile.id))
    .all()
    .map((row: { name: string }) => row.name);
  return chatDisplayTitle(chat, names);
}

/** 最终消息正文：宿主回复流优先，runner 文本兜底；兜底文本由 settleAgentRun 统一清洗。 */
function finalReplyText(runId: string, runnerText?: string): string | undefined {
  const streamed = readRunReplyText(runId);
  if (streamed) return streamed;
  return runnerText || undefined;
}

export function executeRun(
  work: Work,
  process: PiSessionProcess,
  signals: PiHostSignals,
  now = () => new Date().getTime(),
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const { run, profile } = work;
    const isChatSide = run.side === AGENT_SIDE.chat;
    // 执行身份取自 run 自己的记录：`userId` 继续只是 Project 归属（agent_run 的 owner 语义不变），
    // 分身身份取 run 引用的 instance；因此人类消息开出的 run 也以 Agent 身份执行域代码，
    // 宿主不再靠 `userId` 分辨人与 Agent。
    const ctx: ProjectContext = {
      userId: work.ownerId,
      requestId: run.requestId,
      agent: { agentProfileId: work.agentProfileId, instanceId: run.instanceId, runId: run.id },
    };
    const sent = new Set<string>();
    /** 已由 runner 确认送达的通知；`delivered_at` 与它同一时刻落库。 */
    const noticesSent = new Set<string>();
    /** 已写出但未确认的通知：等确认时存 Infinity，被拒后改回下一次允许重试的时刻。 */
    const noticesRetry = new Map<string, number>();
    const close = Effect.tryPromise({ try: () => process.close(), catch: (error) => error });
    const outcome = yield* Effect.exit(
      Effect.gen(function* () {
        const input = yield* Effect.sync(() => firstPendingRunInput(run.id, ctx));
        if (!input) {
          yield* Effect.sync(() =>
            transitionAgentRun(run.id, "aborted", { stopReason: "input_invalid" }, ctx),
          );
          return;
        }
        const projectProfile = yield* Effect.sync(() => getProjectProfile(run.projectId, ctx));
        const prepared = yield* Effect.tryPromise({
          try: () =>
            isChatSide || usesTargetRepository(projectProfile)
              ? Promise.resolve(undefined)
              : prepareRunRepo(run.id, ctx),
          catch: (error) => error,
        });
        const { sessionDirectory } = yield* Effect.sync(() =>
          ensurePiSessionDirectory(run.instanceId),
        );
        const cwd = yield* Effect.try({
          try: () => {
            const path = isChatSide
              ? piInstanceWorkspacePath(run.instanceId)
              : (prepared?.path ?? projectHostWorkspace(projectProfile));
            mkdirSync(path, { recursive: true, mode: 0o700 });
            return path;
          },
          catch: (error) => error,
        });
        const previousFile = yield* Effect.sync(() => previousSessionFile(run.id, ctx));
        const wakePlan = yield* Effect.sync(() =>
          planRunWakeSession({
            runId: run.id,
            instanceId: run.instanceId,
            side: run.side,
            chatId: run.chatId,
            projectId: run.projectId,
            humanWake: isOrdinaryHumanWakeMessage(input.message),
            previousSessionFile: previousFile,
            now: now(),
          }),
        );
        const sessionFile = wakePlan.decision === "switch_session" ? undefined : previousFile;
        const wakeUsageLink = wakePlan.summaryId
          ? {
              summaryId: wakePlan.summaryId,
              wakeAt: wakePlan.wakeAt,
              switchDecision: wakePlan.decision,
            }
          : undefined;
        const runtime = yield* Effect.tryPromise({
          try: machineRuntimeContext,
          catch: (error) => error,
        });
        const hostContext = { userId: work.ownerId, requestId: run.requestId, ...runtime };
        const grantContext = { ...runtime, requestId: run.requestId };
        const remote = yield* Effect.sync(() => {
          const grant = issueRemoteToolGrant(run.id, process, grantContext);
          process.onDispose(() =>
            revokeRemoteToolGrant(run.id, { ...grantContext, now: new Date(now()) }),
          );
          return grant;
        });
        const { model, effort } = yield* Effect.sync(() => resolveSideModel(profile, run.side));
        const sideRuntime = yield* Effect.tryPromise({
          try: () => resolveSideRuntime(run.side, run.projectId, ctx),
          catch: (error) => error,
        });
        const chatSide = yield* Effect.sync(() => {
          if (!isChatSide) return undefined;
          const projectRow = db.select().from(project).where(eq(project.id, run.projectId)).get();
          if (!projectRow) return undefined;
          let currentChat: ReturnType<typeof getChat> | undefined;
          try {
            currentChat = getChat(run.chatId, ctx);
          } catch {
            currentChat = undefined;
          }
          const assistantDm =
            currentChat?.kind === "dm" &&
            currentChat.owner.kind === "human" &&
            currentChat.owner.id === work.ownerId &&
            profile.createdBy === work.ownerId &&
            profile.chatSideEnabled &&
            profile.chatSideAssistant;
          const context: ChatSideContext = {
            assistantDm,
            project: {
              id: projectRow.id,
              name: projectRow.name,
              kind: projectRow.kind,
              description: projectRow.description ?? null,
              agentPrompt: projectRow.agentPrompt ?? null,
            },
            agent: {
              id: profile.id,
              name: profile.name,
              jobTitle: profile.jobTitle ?? null,
              description: profile.description ?? null,
              persona: profile.persona,
            },
          };
          return context;
        });
        const snapshot = yield* Effect.tryPromise({
          try: () =>
            process.open({
              type: "open",
              side: run.side,
              purpose: profile.purpose,
              id: run.id,
              instanceId: run.instanceId,
              sessionId: wakePlan.sessionId!,
              sessionFile,
              sessionDirectory,
              cwd,
              agentDir: resolve(hostPiAgentDir()),
              profileDir: projectPiProfileDirectory(run.projectId),
              providerDir: userPiProviderDirectory(work.ownerId),
              extensionPath: resolve("pi/sprout-extension.ts"),
              ...sideRuntime,
              ...(chatSide ? { chatSide } : {}),
              ...(wakePlan.handoff ? { handoff: wakePlan.handoff } : {}),
              remote,
              situation: resolveRunSituation(run.id, ctx, profile),
              projectContext: { kind: assertProjectAccess(ctx, run.projectId).kind },
              projectLead:
                db
                  .select({ leadProfileId: project.leadProfileId })
                  .from(project)
                  .where(eq(project.id, run.projectId))
                  .get()?.leadProfileId === profile.id,
              profile: {
                id: profile.id,
                purpose: profile.purpose,
                name: profile.name,
                persona: profile.persona,
                ...(profile.description ? { description: profile.description } : {}),
                harness: profile.harness,
                ...(model ? { model } : {}),
                ...(effort ? { effort } : {}),
                updatedAt: profile.updatedAt.toISOString(),
              },
            }),
          catch: (error) => error,
        });
        if (signals.isStopping()) return;
        yield* Effect.sync(() => {
          if (wakePlan.decision === "switch_session" && !snapshot.sessionFile)
            throw new PiHostFailure("session_file_missing", "新 Pi session 未持久化文件");
          let basis: ReturnType<typeof recordRunRepoBasis> | undefined;
          let committedSnapshot: RunConfigSnapshot;
          sqlite.transaction(() => {
            basis = prepared ? recordRunRepoBasis(run.id, prepared, ctx) : undefined;
            if (wakePlan.decision === "switch_session" && wakePlan.consumePendingHandoff) {
              if (
                !consumePendingHandoff({
                  instanceId: run.instanceId,
                  side: run.side,
                  sessionId: wakePlan.sessionId!,
                  now: wakePlan.wakeAt,
                })
              )
                throw new PiHostFailure("session_handoff_conflict", "会话切换状态已变化");
            } else if (wakePlan.decision === "switch_session") {
              applySessionSwitch({
                runId: run.id,
                instanceId: run.instanceId,
                side: run.side,
                chatId: run.chatId,
                projectId: run.projectId,
                previousSessionId: wakePlan.previousSessionId,
                newSessionId: wakePlan.sessionId!,
                newSessionFile: snapshot.sessionFile!,
                startedAt: wakePlan.wakeAt,
                now: wakePlan.wakeAt,
              });
            }
            committedSnapshot = {
              ...snapshot,
              ...(basis ? { repo: basis } : {}),
              ...(wakeUsageLink ? { wakeUsageLink } : {}),
            };
            transitionAgentRun(run.id, "running", { configSnapshot: committedSnapshot }, ctx);
          })();
          process.onDelivered = (messageId, assistantContextHash) => {
            if (signals.isStopping()) return;
            try {
              if (messageId.startsWith(NOTICE_ID_PREFIX)) {
                noticesSent.add(messageId);
                markRunNoticeDelivered(messageId.slice(NOTICE_ID_PREFIX.length), new Date(now()));
              } else markRunInputDelivered(run.id, messageId, ctx, assistantContextHash);
            } catch (error) {
              // 用户停止后迟到的投递确认保持 pending，不升级成进程故障。
              if (!(error instanceof AgentRunError && error.code === "conflict")) throw error;
            }
          };
          process.onRejected = (messageId, reason) => {
            if (signals.isStopping()) return;
            if (messageId.startsWith(NOTICE_ID_PREFIX))
              noticesRetry.set(messageId, now() + NOTICE_RETRY_MS);
            else recordRunInputDeliveryFailure(run.id, messageId, reason, ctx);
          };
          process.onProgress = (event) => recordRunActivity(run.id, event, now());
          // 用量随请求产生，停止/关停途中到达的也要落库；去重由 (run, turn, request) 主键保证。
          process.onRequestUsage = (reports) => {
            recordPiRequestUsage(run.id, reports, new Date(now()), wakeUsageLink);
          };
        });
        // Session/repository preparation can outlive Task responsibility. Select again at
        // the synchronous send boundary; admit persists the attempt before stdin.write.
        const warnSkills = (prepared: PreparedPiMessage) => {
          for (const warning of prepared.warnings)
            recordDiagnostic({
              level: "warn",
              event: "pi.skill_unavailable",
              requestId: run.requestId,
              projectId: run.projectId,
              chatId: run.chatId,
              runId: run.id,
              message: "技能未展开，保留原始 token",
              data: { ...warning },
            });
        };
        const preparedPrompt = yield* Effect.tryPromise({
          try: async () => {
            captureTurnContext({ projectId: run.projectId, runId: run.id }, hostContext);
            process.turnContext = prepareTurnContext(
              { projectId: run.projectId, runId: run.id },
              hostContext,
            );
            process.onTurnContextSubmitted = (receipt) => {
              confirmTurnContext(receipt, hostContext);
            };
            for (;;) {
              const selected = firstPendingRunInput(run.id, ctx);
              if (!selected) {
                transitionAgentRun(run.id, "aborted", { stopReason: "input_invalid" }, ctx);
                return undefined;
              }
              const prepared = isAssistantWorkInput(selected.message)
                ? isChatSide
                  ? prepareSyntheticPiMessage({
                      kind: "assistant_work_input",
                      messageId: selected.message.id,
                      text: selected.message.body,
                    })
                  : await preparePiMessage(
                      {
                        projectId: run.projectId,
                        chatId: run.chatId,
                        messageId: selected.message.id,
                      },
                      sideRuntime.resources,
                      ctx,
                    )
                : selected.message.assistantProposalId
                  ? prepareSyntheticPiMessage({
                      kind: "assistant_work",
                      messageId: selected.message.id,
                      text: `[Human-confirmed assistant proposal ${selected.message.assistantProposalId}; source is program-generated work input]\n${selected.message.body}`,
                    })
                  : isChatSide
                    ? isChatSideMessageInput(selected.message)
                      ? await prepareChatSideMessage(
                          {
                            projectId: run.projectId,
                            chatId: run.chatId,
                            messageId: selected.message.id,
                          },
                          sideRuntime.resources,
                          ctx,
                        )
                      : prepareSyntheticPiMessage({
                          kind: "assistant_human",
                          messageId: selected.message.id,
                          text: selected.message.body,
                        })
                    : selected.message.delegationPromptForChatId
                      ? prepareSyntheticPiMessage({
                          kind: "delegation",
                          messageId: selected.message.id,
                          text: selected.message.body,
                        })
                      : selected.message.taskRecordKind === "start"
                        ? prepareSyntheticPiMessage({
                            kind: "task_start",
                            messageId: selected.message.id,
                            text: selected.message.body,
                          })
                        : await preparePiMessage(
                            {
                              projectId: run.projectId,
                              chatId: run.chatId,
                              messageId: selected.message.id,
                            },
                            sideRuntime.resources,
                            ctx,
                          );
              if (signals.isStopping()) return undefined;
              if (firstPendingRunInput(run.id, ctx)?.message.id !== selected.message.id) continue;
              const delegationMessageId = selected.message.delegationPromptForChatId
                ? selected.message.id
                : null;
              // invalid 时投递与准入行已在同一事务里撤销；absent 表示这条消息不来自委派投递
              // （crew 资源请求也借 delegationPromptForChatId 路由到 lead 对话），照常发送。
              if (
                delegationMessageId &&
                confirmDelegationDelivery(run.id, delegationMessageId) === "invalid"
              )
                continue;
              const send = () => {
                warnSkills(prepared);
                sent.add(selected.message.id);
                if (isAssistantWorkInput(selected.message)) {
                  markAssistantWorkInputAdmitted(run.id, selected.message.id);
                }
                const delivered = process.prompt(prepared);
                if (delegationMessageId)
                  void Promise.resolve(delivered).then(
                    () => acknowledgeDelegationDelivery(run.id, delegationMessageId),
                    () => releaseDelegationDelivery(run.id, delegationMessageId),
                  );
                return delivered;
              };
              if (selected.message.assistantProposalId) {
                const attempted = admitAssistantInput(run.id, selected.message.id, send);
                if (attempted) return { task: attempted };
                continue;
              }
              if (selected.message.automationTriggerId) {
                const attempted = admitAutomationInput(run.id, selected.message.id, send);
                if (attempted) return { task: attempted };
                continue;
              }
              if (selected.message.taskRecordKind !== "start") return { task: send() };
              const attempted = admitTaskStartInput(run.id, selected.message.id, send);
              if (attempted) return { task: attempted };
              // Another writer can invalidate responsibility between selection and admit.
              // The rejected row has been cancelled: select the next input before returning.
            }
          },
          catch: (error) => error,
        });
        const promptTask = preparedPrompt?.task;
        if (!promptTask) return;
        const hints = new InfoHubHintChannel(run.id, hostContext, (hint) =>
          process.infoHubHint?.(hint),
        );
        let hintSampleAt = 0;
        const result = yield* Effect.scoped(
          Effect.gen(function* () {
            const runScope = yield* Effect.scope;
            yield* Effect.gen(function* () {
              while (true) {
                yield* Effect.sleep("100 millis");
                const keepPolling = yield* Effect.tryPromise({
                  try: async () => {
                    try {
                      if (signals.isStopping()) return true;
                      if (!isChatSide && now() - hintSampleAt >= 1000) {
                        hintSampleAt = now();
                        void hints.tick(now()).catch(() => {});
                      }
                      for (const pending of pendingRunInputs(run.id, ctx)) {
                        if (isChatSide && isAssistantWorkInput(pending)) continue;
                        if (sent.has(pending.messageId)) continue;
                        try {
                          const prepared = isAssistantWorkInput(pending)
                            ? isChatSide
                              ? prepareSyntheticPiMessage({
                                  kind: "assistant_work_input",
                                  messageId: pending.messageId,
                                  text: pending.text,
                                })
                              : await preparePiMessage(
                                  {
                                    projectId: run.projectId,
                                    chatId: run.chatId,
                                    messageId: pending.messageId,
                                  },
                                  sideRuntime.resources,
                                  ctx,
                                )
                            : pending.assistantProposalId
                              ? prepareSyntheticPiMessage({
                                  kind: "assistant_work",
                                  messageId: pending.messageId,
                                  text: `[Human-confirmed assistant proposal ${pending.assistantProposalId}; source is program-generated work input]\n${pending.text}`,
                                  ...(isChatSide
                                    ? {
                                        assistantContext: prepareAssistantSteerContext(
                                          run.id,
                                          pending.messageId,
                                          ctx,
                                          new Date(now()),
                                        ),
                                      }
                                    : {}),
                                })
                              : isChatSide
                                ? isChatSideMessageInput(pending)
                                  ? await prepareChatSideMessage(
                                      {
                                        projectId: run.projectId,
                                        chatId: run.chatId,
                                        messageId: pending.messageId,
                                        ...(pending.senderKind === "human"
                                          ? {
                                              assistantContext: prepareAssistantSteerContext(
                                                run.id,
                                                pending.messageId,
                                                ctx,
                                                new Date(now()),
                                              ),
                                            }
                                          : {}),
                                      },
                                      sideRuntime.resources,
                                      ctx,
                                    )
                                  : prepareSyntheticPiMessage({
                                      kind: "assistant_human",
                                      messageId: pending.messageId,
                                      text: pending.text,
                                      assistantContext: prepareAssistantSteerContext(
                                        run.id,
                                        pending.messageId,
                                        ctx,
                                        new Date(now()),
                                      ),
                                    })
                                : pending.delegationPromptForChatId
                                  ? prepareSyntheticPiMessage({
                                      kind: "delegation",
                                      messageId: pending.messageId,
                                      text: pending.text,
                                    })
                                  : pending.taskRecordKind === "start"
                                    ? prepareSyntheticPiMessage({
                                        kind: "task_start",
                                        messageId: pending.messageId,
                                        text: pending.text,
                                      })
                                    : await preparePiMessage(
                                        {
                                          projectId: run.projectId,
                                          chatId: run.chatId,
                                          messageId: pending.messageId,
                                        },
                                        sideRuntime.resources,
                                        ctx,
                                      );
                          if (signals.isStopping()) return true;
                          if (
                            !pendingRunInputs(run.id, ctx).some(
                              (input) => input.messageId === pending.messageId,
                            )
                          )
                            continue;
                          const delegationMessageId = pending.delegationPromptForChatId
                            ? pending.messageId
                            : null;
                          if (
                            delegationMessageId &&
                            confirmDelegationDelivery(run.id, delegationMessageId) === "invalid"
                          )
                            continue;
                          sent.add(pending.messageId);
                          if (pending.assistantProposalId) {
                            admitAssistantInput(run.id, pending.messageId, () =>
                              process.steer(prepared),
                            );
                          } else if (pending.automationTriggerId) {
                            admitAutomationInput(run.id, pending.messageId, () =>
                              process.steer(prepared),
                            );
                          } else if (pending.taskRecordKind === "start") {
                            admitTaskStartInput(run.id, pending.messageId, () =>
                              process.steer(prepared),
                            );
                          } else {
                            warnSkills(prepared);
                            const steered = process.steer(prepared);
                            if (delegationMessageId)
                              void Promise.resolve(steered).then(
                                () => acknowledgeDelegationDelivery(run.id, delegationMessageId),
                                () => releaseDelegationDelivery(run.id, delegationMessageId),
                              );
                          }
                        } catch (error) {
                          recordRunInputDeliveryFailure(
                            run.id,
                            pending.messageId,
                            error instanceof MessageSkillError
                              ? error.code
                              : "Pi runner 通信失败，消息未投递",
                            ctx,
                          );
                          return false;
                        }
                      }
                      try {
                        for (const notice of pendingRunNotices({ runId: run.id }, ctx)) {
                          const key = `${NOTICE_ID_PREFIX}${notice.id}`;
                          if (noticesSent.has(key)) continue;
                          const retryAt = noticesRetry.get(key);
                          if (retryAt !== undefined && now() < retryAt) continue;
                          // 先记成待确认再写：确认前不重复投递，被拒后按退避重试。
                          process.steer(
                            prepareSyntheticPiMessage({
                              kind: "resource_notice",
                              messageId: key,
                              text: noticeDeliveryText(notice),
                            }),
                          );
                          noticesRetry.set(key, Number.POSITIVE_INFINITY);
                        }
                      } catch {
                        // 通知投递失败保留 delivered_at=NULL 等待下一轮；不拉倒 run 也不重复记已发。
                      }
                      return true;
                    } catch {
                      // 投递轮询失败不拉倒宿主；run 级故障由 prompt 路径报告。
                      return false;
                    }
                  },
                  catch: (error) => error,
                });
                if (!keepPolling) return;
              }
            }).pipe(Effect.forkIn(runScope));
            return yield* Effect.tryPromise({ try: () => promptTask, catch: (error) => error });
          }),
        ).pipe(Effect.ensuring(Effect.sync(() => hints.dispose())));
        yield* close;
        yield* Effect.sync(() => {
          if (!signals.isStopping())
            completeAgentRun(
              run.id,
              finalReplyText(run.id, result.text) ?? "",
              result.stopReason,
              ctx,
            );
        });
      }).pipe(
        Effect.catchDefect((error) => Effect.fail(error)),
        Effect.catch((error) =>
          Effect.sync(() => {
            if (!signals.isStopping()) {
              const current = getAgentRun(run.id, ctx);
              if (current.status === "queued" || current.status === "running") {
                const failure =
                  error instanceof PiHostFailure
                    ? error
                    : error instanceof RepositoryError ||
                        error instanceof InfoHubError ||
                        error instanceof MessageSkillError
                      ? new PiHostFailure(error.code, error.message)
                      : new PiHostFailure("run_failed", "Agent run 执行失败");
                // 与宿主级诊断一样保留原因；只取错误分类和消息，不序列化异常附带的凭据等字段。
                const diagnostic = {
                  level: "error" as const,
                  event: "pi_host.run_failed",
                  requestId: run.requestId,
                  projectId: run.projectId,
                  chatId: run.chatId,
                  instanceId: run.instanceId,
                  runId: run.id,
                  message: "Agent run 执行失败",
                  data: {
                    errorName: error instanceof Error ? error.name : "UnknownError",
                    ...(error instanceof Error && "code" in error && typeof error.code === "string"
                      ? { errorCode: error.code }
                      : {}),
                    cause:
                      error instanceof Error
                        ? error.message
                        : typeof error === "string"
                          ? error
                          : "未知错误",
                  },
                };
                console.error("[pi-host] Run 执行失败", diagnostic);
                recordDiagnostic(diagnostic);
                const data = {
                  errorCode: failure.code,
                  errorMessage: failure.message,
                  stopReason: failure.stopReason,
                };
                if (current.status === "queued") transitionAgentRun(run.id, "failed", data, ctx);
                else
                  settleAgentRun(
                    run.id,
                    { status: "failed", ...data, reply: finalReplyText(run.id, failure.text) },
                    ctx,
                  );
              }
            }
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            process.onProgress = undefined;
            clearRunActivity(run.id);
          }),
        ),
      ),
    );
    yield* close.pipe(Effect.catch(() => Effect.void));
    yield* outcome;
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        process.onRequestUsage = undefined;
      }),
    ),
  );
}
