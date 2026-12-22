import { beforeAll, describe, expect, it } from "vite-plus/test";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

type Evidence = {
  created: {
    ok: boolean;
    chatId?: string;
    parentChatId?: string;
    anchorMessageId?: string;
    kind?: string;
  };
  secondThread: { ok: boolean; distinct: boolean; anchorMessageId?: string };
  emptyAnchor: { ok: boolean; hasAnchor: boolean };
  anchorRead: { ids: string[]; hasOlder: boolean };
  latestRead: { ids: string[] };
  humanMessage: { ok: boolean };
  agentMessage: { ok: boolean; senderKind?: string };
  threadMessages: string[];
  handoff: {
    firstId?: string;
    secondId?: string;
    same: boolean;
    parentCount: number;
    body?: string;
    humanForbidden: { ok: boolean; code?: string };
  };
  continueAfterHandoff: { ok: boolean };
  crossUser: { ok: boolean; code?: string };
  archive: {
    before: boolean;
    after: boolean;
    readableAfter: boolean;
    restored: boolean;
    sameInstance: boolean;
    instanceCount: number;
  };
};

let evidence: Evidence;

beforeAll(() => {
  mkdirSync(".verify", { recursive: true });
  const directory = mkdtempSync(resolve(".verify/thread-test-"));
  try {
    const output = execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
      const { migrateDatabase } = await import("./src/db/migrate.ts");
      migrateDatabase();
      const { auth } = await import("./src/lib/auth.ts");
      const projects = await import("./src/server/functions/project.ts");
      const agents = await import("./src/server/functions/agent.ts");
      const chats = await import("./src/server/functions/chat.ts");
      const domainChat = await import("./src/domain/chat.ts");
      const threadDomain = await import("./src/domain/thread.ts");
      const { sqlite } = await import("./src/db/index.ts");
      const signUp = async (tag) => {
        const result = await auth.api.signUpEmail({
          body: { email: tag + "-" + Date.now() + "@example.test", password: "test-pass-p2-c-chat", name: tag },
          returnHeaders: true,
        });
        return { headers: new Headers({ cookie: result.headers.get("set-cookie").split(";")[0] }), userId: result.response.user.id };
      };
      const userA = await signUp("thread-a");
      const userB = await signUp("thread-b");
      const project = await projects.createProjectBoundary({ name: "Thread Project" }, userA.headers, "req_t1");
      const projectId = project.data.id;
      const profile = await agents.createAgentProfileBoundary({ name: "Thread Agent", persona: "测试" }, userA.headers, "req_t2");
      const profileId = profile.data.id;
      await agents.addProjectMemberBoundary({ projectId, agentProfileId: profileId }, userA.headers, "req_t3");
      const dm = await chats.createDirectChatBoundary({ projectId, agentProfileId: profileId }, userA.headers, "req_t4");
      if (!dm.ok) throw new Error("DM 创建失败");
      const parentChatId = dm.data.chat.id;
      const m1 = await chats.sendMessageBoundary({ chatId: parentChatId, body: "父消息一" }, userA.headers, "req_t5");
      const m2 = await chats.sendMessageBoundary({ chatId: parentChatId, body: "父消息二" }, userA.headers, "req_t6");
      if (!m1.ok || !m2.ok) throw new Error("父消息写入失败");

      const created = await chats.createThreadBoundary(
        { parentChatId, anchorMessageId: m1.data.id },
        userA.headers,
        "req_t7",
      );
      if (!created.ok) throw new Error("话题创建失败: " + JSON.stringify(created));
      const threadId = created.data.chat.id;
      const thread = created.data.chat.thread;
      const anchorRead = await chats.readChatBoundary(
        { chatId: parentChatId, anchorMessageId: m1.data.id, limit: 10 },
        userA.headers,
        "req_t8",
      );
      const latestRead = await chats.readChatBoundary({ chatId: parentChatId, limit: 10 }, userA.headers, "req_t9");

      const second = await chats.createThreadBoundary({ parentChatId }, userA.headers, "req_t10");
      const profile2 = await agents.createAgentProfileBoundary({ name: "Empty Agent", persona: "空" }, userA.headers, "req_t11a");
      await agents.addProjectMemberBoundary({ projectId, agentProfileId: profile2.data.id }, userA.headers, "req_t11b");
      const emptyDm = await chats.createDirectChatBoundary({ projectId, agentProfileId: profile2.data.id }, userA.headers, "req_t11");
      const emptyThread = await chats.createThreadBoundary(
        { parentChatId: emptyDm.data.chat.id },
        userA.headers,
        "req_t12",
      );

      const humanMessage = await chats.sendMessageBoundary({ chatId: threadId, body: "话题讨论" }, userA.headers, "req_t13");
      const instance = sqlite.prepare("SELECT id, agent_profile_id FROM agent_instance WHERE chat_id = ?").get(threadId);
      const run = sqlite.prepare("SELECT id FROM agent_run WHERE chat_id = ? ORDER BY queued_at DESC, rowid DESC LIMIT 1").get(threadId);
      const agentCtx = {
        userId: userA.userId,
        requestId: "req_t14",
        agent: { agentProfileId: profileId, instanceId: instance.id, runId: run.id },
      };
      let agentMessage;
      try {
        agentMessage = domainChat.sendMessage(threadId, { senderKind: "agent", senderId: profileId, body: "Agent 回复" }, agentCtx);
      } catch (error) {
        agentMessage = { error: String(error) };
      }
      const threadMessages = await chats.readChatBoundary({ chatId: threadId, limit: 10 }, userA.headers, "req_t15");

      let humanForbidden;
      try {
        threadDomain.sendThreadBack(
          { chatId: threadId, body: "用户结论", requestId: "req_back_human" },
          { userId: userA.userId, requestId: "req_t16" },
        );
        humanForbidden = { ok: true };
      } catch (error) {
        humanForbidden = { ok: false, code: error.code };
      }
      const handoff1 = threadDomain.sendThreadBack(
        { chatId: threadId, body: "结论", requestId: "req_back_1" },
        agentCtx,
      );
      const handoff2 = threadDomain.sendThreadBack(
        { chatId: threadId, body: "结论", requestId: "req_back_1" },
        agentCtx,
      );
      const parentMessages = await chats.readChatBoundary({ chatId: parentChatId, limit: 20 }, userA.headers, "req_t18");
      const parentCount = parentMessages.ok
        ? parentMessages.data.messages.filter((m) => m.body.includes("来自话题：")).length
        : -1;
      const handoffBody = parentMessages.ok ? parentMessages.data.messages.at(-1)?.body : undefined;
      const continueAfter = await chats.sendMessageBoundary({ chatId: threadId, body: "继续讨论" }, userA.headers, "req_t19");
      const crossUser = await chats.readChatBoundary({ chatId: threadId, limit: 5 }, userB.headers, "req_t20");

      const eightDaysAgo = Math.floor(Date.now() / 1000) - 8 * 24 * 60 * 60;
      sqlite.prepare("UPDATE chat_thread SET last_activity_at = ? WHERE chat_id = ?").run(eightDaysAgo, threadId);
      const before = sqlite.prepare("SELECT archived_at FROM chat WHERE id = ?").get(threadId).archived_at !== null;
      threadDomain.sweepThreads(new Date());
      const blocked = sqlite.prepare("SELECT archived_at FROM chat WHERE id = ?").get(threadId).archived_at !== null;
      sqlite.prepare("UPDATE agent_run_input SET disposition = 'delivered', delivered_at = ? WHERE run_id IN (SELECT id FROM agent_run WHERE chat_id = ?)").run(Math.floor(Date.now()/1000), threadId);
      sqlite.prepare("UPDATE agent_run SET status = 'aborted', settled_at = ? WHERE chat_id = ? AND status IN ('queued','running')").run(Math.floor(Date.now()/1000), threadId);
      threadDomain.sweepThreads(new Date());
      const archived = sqlite.prepare("SELECT archived_at FROM chat WHERE id = ?").get(threadId).archived_at !== null;
      const readableAfter = await chats.readChatBoundary({ chatId: threadId, limit: 10 }, userA.headers, "req_t21");
      const restoredSend = await chats.sendMessageBoundary({ chatId: threadId, body: "恢复话题" }, userA.headers, "req_t22");
      const after = sqlite.prepare("SELECT archived_at FROM chat WHERE id = ?").get(threadId).archived_at;
      const instanceCount = sqlite.prepare("SELECT count(*) AS n FROM agent_instance WHERE chat_id = ?").get(threadId).n;

      const evidence = {
        created: { ok: created.ok, chatId: threadId, parentChatId: thread?.parentChatId, anchorMessageId: thread?.anchorMessageId, kind: created.data.chat.kind },
        secondThread: { ok: second.ok, distinct: second.ok && second.data.chat.id !== threadId, anchorMessageId: second.ok ? second.data.chat.thread?.anchorMessageId : undefined },
        emptyAnchor: { ok: emptyThread.ok, hasAnchor: Boolean(emptyThread.ok && emptyThread.data.chat.thread?.anchorMessageId) },
        anchorRead: anchorRead.ok ? { ids: anchorRead.data.messages.map((m) => m.id), hasOlder: anchorRead.data.hasOlder } : { ids: [], hasOlder: false },
        latestRead: latestRead.ok ? { ids: latestRead.data.messages.map((m) => m.id) } : { ids: [] },
        humanMessage: { ok: humanMessage.ok },
        agentMessage: "error" in agentMessage ? { ok: false, senderKind: agentMessage.error } : { ok: true, senderKind: agentMessage.senderKind },
        threadMessages: threadMessages.ok ? threadMessages.data.messages.map((m) => m.body) : [],
        handoff: {
          firstId: handoff1.messageId,
          secondId: handoff2.messageId,
          same: handoff1.messageId === handoff2.messageId,
          parentCount,
          body: handoffBody,
          humanForbidden,
        },
        continueAfterHandoff: { ok: continueAfter.ok },
        crossUser: crossUser.ok ? { ok: true } : { ok: false, code: crossUser.error.code },
        archive: { before, after: blocked, readableAfter: readableAfter.ok, restored: restoredSend.ok && after === null, sameInstance: instanceCount === 1, instanceCount },
      };
      console.log(JSON.stringify({ evidence, m1: m1.data.id, m2: m2.data.id, threadId }));
        `,
      ],
      {
        env: {
          ...process.env,
          DATABASE_URL: join(directory, "thread.sqlite"),
          BETTER_AUTH_SECRET: randomBytes(32).toString("base64url"),
          NODE_ENV: "test",
        },
        encoding: "utf8",
      },
    );
    const parsed = JSON.parse(output.trim().split("\n").at(-1) ?? "{}");
    evidence = parsed.evidence;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 120_000);

describe("thread chats", () => {
  it("creates anchored and empty threads and reads across chats", () => {
    expect(evidence.created.ok).toBe(true);
    expect(evidence.created.kind).toBe("thread");
    expect(evidence.created.anchorMessageId).toBeTruthy();
    expect(evidence.secondThread.ok).toBe(true);
    expect(evidence.secondThread.distinct).toBe(true);
    expect(evidence.secondThread.anchorMessageId).toBeUndefined();
    expect(evidence.emptyAnchor).toEqual({ ok: true, hasAnchor: false });
    expect(evidence.anchorRead.ids.length).toBe(1);
    expect(evidence.latestRead.ids.length).toBeGreaterThanOrEqual(2);
  });

  it("supports both sides in the thread and idempotent handoff without ending it", () => {
    expect(evidence.humanMessage.ok).toBe(true);
    expect(evidence.agentMessage.ok).toBe(true);
    expect(evidence.threadMessages).toContain("话题讨论");
    expect(evidence.threadMessages).toContain("Agent 回复");
    expect(evidence.handoff.same).toBe(true);
    expect(evidence.handoff.humanForbidden).toEqual({ ok: false, code: "forbidden" });
    expect(evidence.handoff.parentCount).toBe(1);
    expect(evidence.handoff.body).toContain("来自话题：");
    expect(evidence.continueAfterHandoff.ok).toBe(true);
    expect(evidence.crossUser.ok).toBe(false);
    expect(evidence.crossUser.code).toBe("not_found");
  });

  it("skips busy threads, archives idle ones, stays readable, and restores on new message", () => {
    expect(evidence.archive.before).toBe(false);
    expect(evidence.archive.after).toBe(false);
    expect(evidence.archive.readableAfter).toBe(true);
    expect(evidence.archive.restored).toBe(true);
    expect(evidence.archive.sameInstance).toBe(true);
  });
});
