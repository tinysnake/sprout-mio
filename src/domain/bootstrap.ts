import { ID_PREFIXES, newId } from "../contracts/ids";
import { db, sqlite } from "../db";
import { chatMember, diagnosticEvent, project, projectMember } from "../db/schema";
import { ensureProjectCrew, initializeCrewLead } from "./chat";
import {
  DEFAULT_ASSISTANT_JOB_TITLE,
  DEFAULT_ASSISTANT_NAME,
  DEFAULT_ASSISTANT_PERSONA,
  insertProjectAssistantProfile,
} from "./project-assistant";

/**
 * 默认 Agent 的固定内容。model 与 effort 留空，运行时沿用宿主 Pi 的默认值，
 * 因此这里不写入任何占位取值。
 */
const DEFAULT_PROJECT_NAME = "我的项目";

export type BootstrapResult = {
  projectId: string;
  agentProfileId: string;
  requestId: string;
};

/**
 * 注册成功后调用。Project、它的 Crew、默认 Agent profile 和成员关系在同一个事务里写入，
 * 任一步失败整体回滚，不留只有 Project 没有成员的半成品。
 *
 * 调用方是 better-auth 的 create.after 钩子，此时注册事务已经提交，这里另开事务不构成嵌套。
 * 播种失败向上抛出，由调用方决定是否让注册成功继续，不在此静默吞掉。
 */
export function createDefaultProjectForHuman(
  userId: string,
  requestId: string,
  now: Date = new Date(),
): BootstrapResult {
  return sqlite.transaction(() => {
    const at = new Date(Math.floor(now.getTime() / 1000) * 1000);
    const projectId = newId(ID_PREFIXES.project);
    const agentProfileId = insertProjectAssistantProfile(userId, projectId, at);

    db.insert(project)
      .values({
        id: projectId,
        name: DEFAULT_PROJECT_NAME,
        kind: "coding",
        description: null,
        leadProfileId: agentProfileId,
        createdBy: userId,
        createdAt: at,
        updatedAt: at,
      })
      .run();

    db.insert(projectMember)
      .values({ projectId, agentProfileId, addedBy: userId, addedAt: at })
      .onConflictDoNothing()
      .run();

    // 注册时的默认 Agent 是第一个 Project Agent，因此同时成为 Crew 的 lead。
    const crewId = ensureProjectCrew(projectId);
    db.insert(chatMember)
      .values({ chatId: crewId, memberKind: "agent", memberId: agentProfileId })
      .onConflictDoNothing()
      .run();
    initializeCrewLead(crewId, agentProfileId);

    db.insert(diagnosticEvent)
      .values({
        id: newId(ID_PREFIXES.diagnostic),
        at,
        level: "info",
        event: "project.default_created",
        requestId,
        projectId,
        message: "默认 Project 与默认 Agent 已创建",
        data: JSON.stringify({ agentProfileId, name: DEFAULT_PROJECT_NAME }),
      })
      .run();

    return { projectId, agentProfileId, requestId };
  })();
}

/** 供测试与文档引用，避免默认文案在多处重复。 */
export const defaultProjectSeed = {
  projectName: DEFAULT_PROJECT_NAME,
  agentName: DEFAULT_ASSISTANT_NAME,
  jobTitle: DEFAULT_ASSISTANT_JOB_TITLE,
  persona: DEFAULT_ASSISTANT_PERSONA,
} as const;
