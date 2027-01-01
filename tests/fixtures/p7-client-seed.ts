import { eq } from "drizzle-orm";
import { db, sqlite } from "../../src/db";
import { user } from "../../src/db/schema";
import { createProject } from "../../src/domain/project";
import { createAgentProfile, addProjectMember } from "../../src/domain/agent";
import { createDirectChat } from "../../src/domain/chat";
import { createMachine } from "../../src/domain/machine";
import { createTask } from "../../src/domain/task";
import { createCrewChat } from "./crew-chat";
const human = db.select().from(user).where(eq(user.email, process.env.P7_EMAIL!)).get()!;
const ctx = { userId: human.id, requestId: "req_p7-client-seed" };
const project = createProject({ name: "P7 深链 Project", description: "客户端门禁专用" }, ctx);
const agent = createAgentProfile(
  { name: "P7 Agent", persona: "只用于导航测试", harness: "pi" },
  ctx,
);
addProjectMember(project.id, agent.id, ctx);
const dm = createDirectChat(project.id, agent.id, ctx).chat;
const assistantId = project.leadProfileId;
if (!assistantId) throw new Error("P7 Project 缺少固定小助理 lead");
const group = createCrewChat(
  project.id,
  {
    projectId: project.id,
    title: "P7 Group",
    members: [
      { kind: "human", id: human.id },
      { kind: "agent", id: assistantId },
      { kind: "agent", id: agent.id },
    ],
    initialOwner: { kind: "agent", id: assistantId },
  },
  { kind: "human", userId: human.id, ctx },
);
if (group.leadProfileId !== assistantId)
  throw new Error("P7 Group 的 lead 必须等于本夹具显式指定的 lead");
const machine = createMachine(
  { name: "P7 Machine" },
  { ...ctx, bootId: "p7-client", now: new Date() },
);
const task = createTask({ projectId: project.id, title: "P7 Task" }, ctx);
console.log(
  JSON.stringify({
    projectId: project.id,
    projectName: project.name,
    agentId: agent.id,
    dmId: dm.id,
    groupId: group.id,
    channelId: group.id,
    machineId: machine.detail.machine.id,
    taskId: task.detail.task.id,
    migration: sqlite
      .prepare("SELECT id, hash FROM __drizzle_migrations ORDER BY id DESC LIMIT 1")
      .get(),
  }),
);
sqlite.close();
