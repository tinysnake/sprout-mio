import { and, eq } from "drizzle-orm";
import { agentProfileIdSchema } from "../contracts/agent";
import { cronRuleDraftSchema } from "../contracts/automation";
import { ID_PREFIXES, newId } from "../contracts/ids";
import { db, sqlite } from "../db";
import { agentProfile, project, projectMember, webhookRule } from "../db/schema";
import { nextCronOccurrence } from "./cron-schedule";

/**
 * 每个 Project 默认的 retained 工作空间巡检规则（固定常量，不提供界面配置）。
 * 每 5 天（cron 日字段步进 5）触发，目标是 Project 的小助理（dm_agent），由 Agent 自己分析
 * sprout_lease_list 的事实并发审批卡片；代码不硬编码推荐结论，也不自动删除。
 */
export const WORKSPACE_RETENTION_RULE_NAME = "工作空间保留清理巡检";
export const WORKSPACE_RETENTION_CRON = {
  expression: "0 9 */5 * *",
  timezone: "UTC",
} as const;

export const WORKSPACE_RETENTION_INSTRUCTION = `巡检本 Project 已保留（retained）的工作空间，并向 Human 提议清理。

请严格按以下步骤执行：
1. 调用 sprout_lease_list 读取全部工作空间的真实事实（environmentId、kind、state、holderInstanceId、changedAt、resourceState、cleanliness 及其 reason）。不要凭记忆猜测，也不要只依据旧消息。
2. 只考虑租约状态 state=free（无持有者）且资源状态 resourceState=retained 的工作空间；state 为 held/fencing 或资源状态不是 retained 的，只做说明，绝不列入推荐删除。
3. 重点看无持有者且 changedAt 距今超过 5 天（5×24 小时）未变化的工作空间。判断时请自己结合事实推理，不要机械套用规则：
   - cleanliness=clean（干净，可安全复用或回收）且长期无持有、超过 5 天的，通常可列为“推荐删除”候选；若你判断它最近仍可能被复用（例如这是该类型唯一干净可复用空间），可建议保留并说明理由。
   - cleanliness=dirty（有未提交改动、独有提交、或释放时快照不干净）的，不自动推荐删除；长期闲置时可列为“需人工确认（dirty）”，说明风险。
   - freshness 或必要性有疑问的（例如不足 5 天、数据不完整），列为“保留/待观察”并给出理由。
4. cleanliness=unknown（例如旧容器没有保留快照、目录缺失、分支不一致、Git 检查失败）或 resourceState=lost 的，一律归入“需进一步排查”：不得推荐自动删除，必须明确写出 environmentId、kind、原因和建议的人工检查动作。
5. 若没有推荐删除、也没有需进一步排查的条目，只回复一段简短结论即可，不必发审批卡片。
6. 如果存在推荐删除的条目：
   - 先整理一份简洁报告：逐条列出 environmentId、kind、当前状态、changedAt（距今天数）、cleanliness（含 reason）、你的建议（删除 / 保留 / 需进一步排查）与理由。
   - 调用 sprout_approval_create（kind="blocking"）发审批卡片给 Human，标题说明“工作空间清理确认”。卡片问题中必须逐条列出推荐删除的 environmentId、依据和影响（worktree 只删检出、保留分支；container 删除容器与卷），并单独、明确列出“需进一步排查”的条目（标明它们不在可删除选项中）。然后等待 Human 回答。
7. 只有 Human 在审批卡片中明确确认删除的 environmentId，才可逐个调用 sprout_lease_destroy（requestId 每次新建、confirm=true）执行销毁；Human 未确认、或需进一步排查的，绝不调用。若某条在确认后状态已变化或销毁失败，如实报告，不要绕过或重复重试。
8. 完成后给出一段简短结果总结（已销毁哪些、Human 未确认哪些、需排查哪些）。`;

type DefaultRuleInput = {
  projectId: string;
  createdBy: string;
  assistantProfileId: string;
  now: Date;
};

/** 在当前事务里插入默认巡检规则；调用方需保证 project/小助理成员关系已写入。 */
export function insertDefaultWorkspaceRetentionRule(input: DefaultRuleInput): boolean {
  // 旧库触发器自动建的小助理可能带 32 位 hex id，不符合当前 id 契约；跳过而不是让启动/建项目失败。
  if (!agentProfileIdSchema.safeParse(input.assistantProfileId).success) return false;
  const draft = cronRuleDraftSchema.parse({
    projectId: input.projectId,
    name: WORKSPACE_RETENTION_RULE_NAME,
    enabled: true,
    instruction: WORKSPACE_RETENTION_INSTRUCTION,
    action: { kind: "dm_agent", agentProfileId: input.assistantProfileId },
    ...WORKSPACE_RETENTION_CRON,
  });
  const at = new Date(Math.floor(input.now.getTime() / 1000) * 1000);
  const nextAt = nextCronOccurrence(draft, at);
  db.insert(webhookRule)
    .values({
      ...draft,
      id: newId(ID_PREFIXES.webhookRule),
      createdBy: input.createdBy,
      source: "cron",
      revision: 0,
      nextAt,
      createdAt: at,
      updatedAt: at,
    })
    .run();
  return true;
}

/**
 * 给尚未拥有默认巡检规则的项目补建规则（启动时幂等回填）。
 * 只投向有账号小助理（lead profile 为 assistant 且仍是项目成员）的 Project，不新增投递目标。
 */
export function ensureDefaultWorkspaceRetentionRules(now: Date = new Date()): number {
  return sqlite.transaction(() => {
    let created = 0;
    for (const row of db.select().from(project).all()) {
      if (!row.leadProfileId) continue;
      const assistant = db
        .select()
        .from(agentProfile)
        .where(and(eq(agentProfile.id, row.leadProfileId), eq(agentProfile.purpose, "assistant")))
        .get();
      if (!assistant) continue;
      const member = db
        .select()
        .from(projectMember)
        .where(
          and(eq(projectMember.projectId, row.id), eq(projectMember.agentProfileId, assistant.id)),
        )
        .get();
      if (!member) continue;
      const existing = db
        .select()
        .from(webhookRule)
        .where(
          and(
            eq(webhookRule.projectId, row.id),
            eq(webhookRule.source, "cron"),
            eq(webhookRule.name, WORKSPACE_RETENTION_RULE_NAME),
          ),
        )
        .get();
      if (existing) continue;
      if (
        insertDefaultWorkspaceRetentionRule({
          projectId: row.id,
          createdBy: row.createdBy,
          assistantProfileId: assistant.id,
          now,
        })
      ) {
        created += 1;
      }
    }
    return created;
  })();
}
