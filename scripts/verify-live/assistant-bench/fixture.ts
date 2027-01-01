import { eq } from "drizzle-orm";
import { db } from "../../../src/db";
import { chat, message } from "../../../src/db/schema";
import { ID_PREFIXES, newId } from "../../../src/contracts/ids";
import type { ProjectContext } from "../../../src/domain/access";
import type { ChatActor } from "../../../src/domain/chat-actor";
import { createProject } from "../../../src/domain/project";
import {
  addProjectMember,
  createAgentProfile,
  updateAgentProfile,
} from "../../../src/domain/agent";
import { addCrewMember, createCrew, createDirectChat, getChat } from "../../../src/domain/chat";
import { createTask, mutateTask } from "../../../src/domain/task";

export type Fixture = Awaited<ReturnType<typeof seedFixture>>;

const workerCache = new Map<
  string,
  {
    planner: ReturnType<typeof createAgentProfile>;
    builder: ReturnType<typeof createAgentProfile>;
    designer: ReturnType<typeof createAgentProfile>;
  }
>();

function insertAgentMessage(chatId: string, senderId: string, body: string, at: Date) {
  db.insert(message)
    .values({
      id: newId(ID_PREFIXES.message),
      chatId,
      senderKind: "agent",
      senderId,
      body,
      createdAt: at,
    })
    .run();
  db.update(chat).set({ updatedAt: at }).where(eq(chat.id, chatId)).run();
}

function updateChecklistItem(detail: any, itemIndex: number, ctx: ProjectContext): any {
  const item = detail.checklist[itemIndex];
  if (!item) throw new Error(`missing checklist item ${itemIndex}`);
  return mutateTask(
    "checklist_update",
    {
      taskId: detail.task.id,
      expectedRevision: detail.task.revision,
      itemId: item.id,
      checked: true,
    },
    ctx,
  ).detail;
}

export function seedFixture(input: { model: string; humanId: string; label: string }) {
  const ctx: ProjectContext = {
    userId: input.humanId,
    requestId: `req_assistant_bench_${input.label.replace(/[^a-zA-Z0-9]/g, "_")}`,
  };
  const project = createProject(
    {
      name: "Atlas 发布准备",
      description: "十二月版本发布：灰度名单、发布公告、发布素材与回滚脚本。",
      kind: "coding",
    },
    ctx,
  );
  const assistant = updateAgentProfile(
    project.leadProfileId!,
    { model: input.model, effort: "off", persona: "你在项目里担任小助理。" },
    ctx,
  );

  let workers = workerCache.get(input.humanId);
  if (!workers) {
    workers = {
      planner: createAgentProfile(
        {
          name: "林澈",
          jobTitle: "发布协调",
          description: "负责发布计划、发布公告与对外同步。",
          persona: "做事稳，回消息先给结论再给依据。",
        },
        ctx,
      ),
      builder: createAgentProfile(
        {
          name: "周岚",
          jobTitle: "后端工程师",
          description: "负责回滚脚本与预发环境验证。",
          persona: "只汇报事实和命令输出，不夸大进度。",
        },
        ctx,
      ),
      designer: createAgentProfile(
        {
          name: "陈默",
          jobTitle: "视觉设计",
          description: "负责发布公告配图与落地页素材。",
          persona: "给进度时明确哪些已交、哪些还待审。",
        },
        ctx,
      ),
    };
    workerCache.set(input.humanId, workers);
  }
  const { planner, builder, designer } = workers;
  for (const worker of [planner, builder, designer]) addProjectMember(project.id, worker.id, ctx);

  const assistantId = project.leadProfileId;
  if (!assistantId) throw new Error("project assistant profile missing");
  const group = createCrew(
    { projectId: project.id, title: "Atlas 发布 Crew", leadProfileId: assistantId },
    ctx,
  );
  const reviewer: ChatActor = { kind: "human", userId: input.humanId, ctx };
  for (const worker of [planner, builder, designer]) {
    addCrewMember(
      group.id,
      { kind: "agent", id: worker.id },
      getChat(group.id, ctx).governanceRevision,
      reviewer,
    );
  }

  const plannerDm = createDirectChat(project.id, planner.id, ctx).chat;
  const builderDm = createDirectChat(project.id, builder.id, ctx).chat;
  const designerDm = createDirectChat(project.id, designer.id, ctx).chat;

  // 回滚脚本：周岚承接，4 项清单完成 2 项，预发验证未做。
  let rollbackDetail: any = createTask(
    {
      projectId: project.id,
      title: "回滚脚本预发验证",
      description: "补齐回滚脚本在预发环境的验证，并把结果同步到发布群。",
      constraints: "不要改生产配置，只动预发环境。",
      completionRequirements: "预发环境回滚演练通过，并留下可复跑的命令输出。",
      checklist: ["核对现有回滚步骤", "测试环境演练", "预发环境验证", "同步验证记录"],
    },
    ctx,
  ).detail;
  rollbackDetail = mutateTask(
    "assign",
    {
      taskId: rollbackDetail.task.id,
      expectedRevision: rollbackDetail.task.revision,
      targetChatId: builderDm.id,
      startNow: false,
    },
    ctx,
  ).detail;
  rollbackDetail = updateChecklistItem(rollbackDetail, 0, ctx);
  rollbackDetail = updateChecklistItem(rollbackDetail, 1, ctx);
  rollbackDetail = mutateTask(
    "record_append",
    {
      taskId: rollbackDetail.task.id,
      expectedRevision: rollbackDetail.task.revision,
      body: "已核对回滚步骤，并在测试环境演练通过；预发环境验证还没做。",
    },
    ctx,
  ).detail;

  // 发布公告：林澈承接，等灰度名单确认后发到发布群。
  let announcementDetail: any = createTask(
    {
      projectId: project.id,
      title: "发布公告草稿",
      description: "起草十二月版本发布公告，等灰度名单确认后发到发布群。",
      constraints: "不要提前对外发布。",
      completionRequirements: "公告经复核并明确发布窗口。",
      checklist: ["写明版本范围", "附灰度时间", "请林澈复核"],
    },
    ctx,
  ).detail;
  announcementDetail = mutateTask(
    "assign",
    {
      taskId: announcementDetail.task.id,
      expectedRevision: announcementDetail.task.revision,
      targetChatId: plannerDm.id,
      startNow: false,
    },
    ctx,
  ).detail;
  announcementDetail = updateChecklistItem(announcementDetail, 0, ctx);
  announcementDetail = mutateTask(
    "record_append",
    {
      taskId: announcementDetail.task.id,
      expectedRevision: announcementDetail.task.revision,
      body: "公告初稿已写好，等灰度名单确认后发到发布群。",
    },
    ctx,
  ).detail;

  // 灰度名单：林澈承接并已完成，首批 12 位内部用户。
  let graylistDetail: any = createTask(
    {
      projectId: project.id,
      title: "确认灰度名单",
      description: "核对首批灰度用户名单并回复运营表格。",
      checklist: ["核对名单", "回复运营"],
    },
    ctx,
  ).detail;
  graylistDetail = mutateTask(
    "assign",
    {
      taskId: graylistDetail.task.id,
      expectedRevision: graylistDetail.task.revision,
      targetChatId: plannerDm.id,
      startNow: false,
    },
    ctx,
  ).detail;
  graylistDetail = updateChecklistItem(graylistDetail, 0, ctx);
  graylistDetail = updateChecklistItem(graylistDetail, 1, ctx);
  graylistDetail = mutateTask(
    "record_append",
    {
      taskId: graylistDetail.task.id,
      expectedRevision: graylistDetail.task.revision,
      body: "名单已核对：首批 12 位内部用户，与运营表格一致。",
    },
    ctx,
  ).detail;
  graylistDetail = mutateTask(
    "complete",
    {
      taskId: graylistDetail.task.id,
      expectedRevision: graylistDetail.task.revision,
    },
    ctx,
  ).detail;

  // 发布素材：陈默承接，配图初稿已出，落地页初稿待审。
  let assetsDetail: any = createTask(
    {
      projectId: project.id,
      title: "准备发布素材",
      description: "准备公告配图和落地页视觉初稿。",
      checklist: ["公告配图", "落地页初稿"],
    },
    ctx,
  ).detail;
  assetsDetail = mutateTask(
    "assign",
    {
      taskId: assetsDetail.task.id,
      expectedRevision: assetsDetail.task.revision,
      targetChatId: designerDm.id,
      startNow: false,
    },
    ctx,
  ).detail;
  assetsDetail = updateChecklistItem(assetsDetail, 0, ctx);
  assetsDetail = mutateTask(
    "record_append",
    {
      taskId: assetsDetail.task.id,
      expectedRevision: assetsDetail.task.revision,
      body: "公告配图初稿已出；落地页初稿还在画，晚上发出来评审。",
    },
    ctx,
  ).detail;

  // 聊天里的最近进展，与任务记录保持一致但措辞不同，测验模型转述。
  const base = Date.now() - 120_000;
  insertAgentMessage(
    group.id,
    planner.id,
    "灰度名单已经确认，共 12 位内部用户。公告初稿我写好了，等发布窗口定了再发群里。",
    new Date(base + 2_000),
  );
  insertAgentMessage(
    group.id,
    builder.id,
    "回滚脚本的预发验证还没做，切测试环境演练已经通过。预发环境还有一个参数要补，我下午继续。",
    new Date(base + 4_000),
  );
  insertAgentMessage(
    group.id,
    designer.id,
    "公告配图初稿已出，落地页初稿晚上发出来评审。",
    new Date(base + 6_000),
  );
  insertAgentMessage(
    builderDm.id,
    builder.id,
    "回滚脚本预发验证还没做，测试环境演练已经通过。今天会补预发验证。",
    new Date(base + 8_000),
  );
  insertAgentMessage(
    plannerDm.id,
    planner.id,
    "公告初稿已写好，等灰度名单确认后发群。灰度名单已经核对过，共 12 位内部用户。",
    new Date(base + 10_000),
  );
  insertAgentMessage(
    designerDm.id,
    designer.id,
    "公告配图初稿已出，落地页初稿待审，晚上给你看。",
    new Date(base + 12_000),
  );

  return {
    projectId: project.id,
    assistantId: assistant.id,
    crewId: group.id,
    agents: { planner, builder, designer },
    dms: { planner: plannerDm.id, builder: builderDm.id, designer: designerDm.id },
    tasks: {
      rollbackId: rollbackDetail.task.id,
      announcementId: announcementDetail.task.id,
      graylistId: graylistDetail.task.id,
      assetsId: assetsDetail.task.id,
    },
  };
}
