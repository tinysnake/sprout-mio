import { describe, expect, it } from "vite-plus/test";
import {
  clearRunActivity,
  readRunActivity,
  readRunReplyText,
  recordRunActivity,
  settleRunActivity,
} from "../src/server/pi-host/run-activity";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function scenario(body: string) {
  const directory = mkdtempSync(join(tmpdir(), "sprout-agent-run-"));
  try {
    const output = execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
      import assert from 'node:assert/strict';
      const { migrateDatabase } = await import('./src/db/migrate.ts');
      migrateDatabase();
      const { sqlite } = await import('./src/db/index.ts');
      const { createProject } = await import('./src/domain/project.ts');
      const agents = await import('./src/domain/agent.ts');
      const dm = await import('./src/domain/chat.ts');
      const runs = await import('./src/domain/agent-run.ts');
      const ctx = { userId: 'run-owner', requestId: 'req_agent_run_test' };
      const other = { userId: 'other-owner', requestId: 'req_other_test' };
      for (const userId of [ctx.userId, other.userId]) sqlite.prepare('INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)').run(userId,userId,userId+'@example.test');
      const project = createProject({ name: 'Run Project' }, ctx);
      const otherProject = createProject({ name: 'Other Project' }, other);
      const profile = agents.createAgentProfile({ name: 'Run Agent', persona: 'Original persona', harness: 'pi', model: 'test/model', effort: 'off' }, ctx);
      agents.addProjectMember(project.id, profile.id, ctx);
      const direct = dm.createDirectChat(project.id, profile.id, ctx);
      const send = (body) => dm.sendMessage(direct.chat.id, { senderKind: 'human', senderId: ctx.userId, body }, ctx);
      const first = send('first input');
      const run = runs.listAgentRuns(direct.chat.id, ctx)[0];
      const snapshot = { provider:'test', model:'model', thinking:'off', tools:['read'], extensions:['sprout-extension'], sessionId:run.sessionId, sessionFile:'/tmp/test-session.jsonl', cwd:'/tmp', sdkVersion:'protocol-stub', profile:{ id:profile.id, name:profile.name, persona:profile.persona, harness:'pi', model:profile.model, effort:profile.effort, updatedAt:profile.updatedAt } };
      const count = (table) => sqlite.prepare('SELECT count(*) AS n FROM '+table).get().n;
      ${body}
      sqlite.close();
      console.log('PASS agent-run behavior');
    `,
      ],
      {
        env: {
          ...process.env,
          DATABASE_URL: join(directory, "run.sqlite"),
          BETTER_AUTH_SECRET: randomBytes(32).toString("base64url"),
          NODE_ENV: "test",
        },
        encoding: "utf8",
        timeout: 60000,
      },
    );
    expect(output).toContain("PASS agent-run behavior");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("Agent run 持久不变量", () => {
  it("每条 human 输入恰好一行并追加到当前 run，数据库拒绝第二个活跃 run", () => {
    scenario(`
      send('second input');
      assert.equal(count('agent_run'),1);
      assert.equal(count('agent_run_input'),2);
      assert.equal(count('message'),2);
      assert.deepEqual(runs.listAgentRunInputs(run.id,ctx).map(x=>x.disposition),['pending','pending']);
      assert.throws(()=>sqlite.prepare("INSERT INTO agent_run (id,instance_id,chat_id,project_id,request_id,status,session_id) VALUES ('duplicate',?,?,?,?,'queued',?)").run(run.instanceId,run.chatId,run.projectId,run.requestId,run.sessionId),/UNIQUE constraint/);
      assert.throws(()=>sqlite.prepare('INSERT INTO agent_run_input (message_id,run_id) VALUES (?,?)').run(first.id,run.id),/UNIQUE constraint/);
    `);
  });

  it("诊断失败回滚 human 消息与 run 输入，已存在消息不会被删除", () => {
    scenario(`
      sqlite.exec("CREATE TRIGGER reject_run_input BEFORE INSERT ON agent_run_input BEGIN SELECT RAISE(ABORT,'input unavailable'); END");
      assert.throws(()=>send('must roll back'),/input unavailable/);
      assert.equal(count('message'),1);
      assert.equal(count('agent_run_input'),1);
      sqlite.exec('DROP TRIGGER reject_run_input');
      sqlite.exec("CREATE TRIGGER reject_diagnostic BEFORE INSERT ON diagnostic_event BEGIN SELECT RAISE(ABORT,'diagnostic unavailable'); END");
      assert.throws(()=>runs.transitionAgentRun(run.id,'running',{configSnapshot:snapshot},ctx),/diagnostic unavailable/);
      assert.equal(runs.getAgentRun(run.id,ctx).status,'queued');
    `);
  });

  it("合法迁移保存实际快照，非法迁移及 stopReason error 被拒绝且不产生 agent 消息", () => {
    scenario(`
      assert.throws(()=>runs.transitionAgentRun(run.id,'completed',{},ctx),e=>e.code==='conflict');
      runs.transitionAgentRun(run.id,'running',{configSnapshot:snapshot},ctx);
      runs.markRunInputDelivered(run.id,first.id,ctx);
      const nullStopInsert = "INSERT INTO agent_run (id,instance_id,chat_id,project_id,request_id,status,queued_at,started_at,settled_at,stop_reason,session_id,config_snapshot,assistant_message_id) SELECT 'invalid-null-stop',instance_id,chat_id,project_id,request_id,'completed',queued_at,started_at,unixepoch(),NULL,session_id,config_snapshot,? FROM agent_run WHERE id=?";
      assert.throws(()=>sqlite.prepare(nullStopInsert).run(first.id,run.id),/CHECK constraint/);
      agents.updateAgentProfile(profile.id,{persona:'Changed later',model:'other/model'},ctx);
      assert.equal(runs.getAgentRun(run.id,ctx).configSnapshot.profile.persona,'Original persona');
      assert.throws(()=>runs.completeAgentRun(run.id,'false success','error',ctx),e=>e.code==='conflict');
      assert.equal(count('message'),1);
      const done = runs.completeAgentRun(run.id,'Real result through sendMessage','stop',ctx);
      const reply = dm.listMessages(run.chatId,ctx)[1];
      assert.equal(done.status,'completed');
      assert.equal(done.assistantMessageId,reply.id);
      assert.equal(reply.senderId,profile.id);
      assert.equal(reply.senderKind,'agent');
      assert.throws(()=>runs.transitionAgentRun(run.id,'running',{configSnapshot:snapshot},ctx),e=>e.code==='conflict');
    `);
  });

  for (const status of ["failed", "aborted", "interrupted", "completed"]) {
    it(`${status} 把本轮全文保存为一条消息，重复收尾不再发消息`, () => {
      scenario(`
        runs.transitionAgentRun(run.id,'running',{configSnapshot:snapshot},ctx);
        const body = '先说明\\n\\n工具失败后的汇报';
        const outcome = { status: '${status}', reply: body, ...('${status}' === 'completed' ? { stopReason: 'stop' } : { errorCode: 'test_error', errorMessage: '工具失败' }) };
        const settle = () => '${status}' === 'aborted'
          ? runs.abortAgentRun(run.id,ctx,body)
          : '${status}' === 'completed'
            ? runs.completeAgentRun(run.id,body,'stop',ctx)
            : runs.settleAgentRun(run.id,outcome,ctx);
        const settled = settle();
        const messages = dm.listMessages(run.chatId,ctx);
        assert.equal(settled.status,'${status}');
        assert.equal(messages.length,2);
        assert.equal(messages[1].body,body);
        assert.equal(messages[1].senderKind,'agent');
        assert.equal(messages[1].senderId,profile.id);
        assert.equal(settled.assistantMessageId,messages[1].id);
        assert.throws(settle,e=>e.code==='conflict');
        assert.equal(dm.listMessages(run.chatId,ctx).length,2);
      `);
    });
  }

  it("queued 取消忽略正文，失败收尾诊断错误会回滚消息与状态", () => {
    scenario(`
      assert.throws(()=>runs.settleAgentRun(run.id,{status:'failed',errorCode:'test',errorMessage:'失败',reply:'不该发出'},ctx),e=>e.code==='conflict');
      assert.equal(count('message'),1);
      runs.transitionAgentRun(run.id,'running',{configSnapshot:snapshot},ctx);
      sqlite.exec("CREATE TRIGGER reject_settle BEFORE INSERT ON diagnostic_event WHEN NEW.event='agent_run.failed' BEGIN SELECT RAISE(ABORT,'settle unavailable'); END");
      assert.throws(()=>runs.settleAgentRun(run.id,{status:'failed',errorCode:'test',errorMessage:'失败',reply:'不能部分保存'},ctx),/settle unavailable/);
      assert.equal(runs.getAgentRun(run.id,ctx).status,'running');
      assert.equal(count('message'),1);
      sqlite.exec('DROP TRIGGER reject_settle');
      runs.abortAgentRun(run.id,ctx);
      send('next input');
      const queued = runs.listAgentRuns(run.chatId,ctx)[1];
      assert.equal(runs.abortAgentRun(queued.id,ctx,'从未运行不该发出').status,'aborted');
      assert.equal(count('message'),2);
    `);
  });

  it("agent 合并消息超过 8000 字可完整读回，人类输入仍拒绝超限", () => {
    scenario(`
      const { sendMessageInput, messageSchema } = await import('./src/contracts/chat.ts');
      const body = '全文'.repeat(5000);
      assert.equal(sendMessageInput.safeParse({senderKind:'human',senderId:ctx.userId,body}).success,false);
      runs.transitionAgentRun(run.id,'running',{configSnapshot:snapshot},ctx);
      runs.completeAgentRun(run.id,body,'stop',ctx);
      const messages = dm.listMessages(run.chatId,ctx);
      assert.equal(messages.length,2);
      assert.equal(messageSchema.parse(messages[1]).body,body);
    `);
  });

  it("回复仍经过 sendMessage 成员与 instance 校验，失败不会留下部分完成状态", () => {
    scenario(`
      runs.transitionAgentRun(run.id,'running',{configSnapshot:snapshot},ctx);
      sqlite.prepare("DELETE FROM chat_member WHERE chat_id=? AND member_kind='agent'").run(run.chatId);
      assert.throws(()=>runs.completeAgentRun(run.id,'must reject','stop',ctx),e=>e.code==='not_found');
      assert.equal(count('message'),1);
      assert.equal(runs.getAgentRun(run.id,ctx).status,'running');
    `);
  });

  it("查询隔离 Project，run 归属取 chat 而非损坏的 instance.projectId", () => {
    scenario(`
      for (const action of [()=>runs.getAgentRun(run.id,other),()=>runs.listAgentRunInputs(run.id,other),()=>runs.listAgentRuns(run.chatId,other)]) assert.throws(action,e=>e.code==='not_found');
      sqlite.prepare('UPDATE agent_instance SET project_id=? WHERE id=?').run(otherProject.id,run.instanceId);
      runs.transitionAgentRun(run.id,'interrupted',{errorCode:'test'},ctx);
      send('new input');
      const next = runs.listAgentRuns(run.chatId,ctx)[1];
      assert.equal(next.projectId,project.id);
      assert.equal(runs.queuedRunWork()[0].ownerId,ctx.userId);
      assert.throws(()=>runs.getAgentRun(next.id,other),e=>e.code==='not_found');
    `);
  });

  it("恢复 queued 与 running 为 interrupted，保留 completed，诊断失败回滚且恢复幂等", () => {
    scenario(`
      runs.transitionAgentRun(run.id,'running',{configSnapshot:snapshot},ctx);
      runs.completeAgentRun(run.id,'finished','stop',ctx);
      send('abandoned');
      const queued = runs.listAgentRuns(run.chatId,ctx)[1];
      sqlite.exec("CREATE TRIGGER reject_recovery BEFORE INSERT ON diagnostic_event WHEN NEW.event='agent_run.interrupted' BEGIN SELECT RAISE(ABORT,'recovery unavailable'); END");
      assert.throws(()=>runs.recoverAgentRuns(),/recovery unavailable/);
      assert.equal(runs.getAgentRun(queued.id,ctx).status,'queued');
      sqlite.exec('DROP TRIGGER reject_recovery');
      runs.recoverAgentRuns();
      send('running abandoned');
      const active = runs.listAgentRuns(run.chatId,ctx)[2];
      runs.transitionAgentRun(active.id,'running',{configSnapshot:snapshot},ctx);
      runs.recoverAgentRuns();
      runs.recoverAgentRuns();
      assert.deepEqual(runs.listAgentRuns(run.chatId,ctx).map(x=>x.status),['completed','interrupted','interrupted']);
      assert.equal(sqlite.prepare("SELECT count(*) AS n FROM diagnostic_event WHERE event='agent_run.interrupted'").get().n,2);
    `);
  });

  it("活跃查询只回在跑的 run，最近一条回最新 run", () => {
    scenario(`
      const settle = (body) => {
        const current = runs.listActiveAgentRuns(direct.chat.id,ctx)[0];
        runs.transitionAgentRun(current.id,'running',{configSnapshot:snapshot},ctx);
        for (const input of runs.listAgentRunInputs(current.id,ctx)) runs.markRunInputDelivered(current.id,input.messageId,ctx);
        runs.completeAgentRun(current.id,body,'stop',ctx);
      };
      settle('one'); send('two');
      settle('two'); send('three');
      settle('three'); send('four');
      const running = runs.listActiveAgentRuns(direct.chat.id,ctx)[0];
      runs.transitionAgentRun(running.id,'running',{configSnapshot:snapshot},ctx);
      assert.deepEqual(runs.listAgentRuns(direct.chat.id,ctx).map(x=>x.status),['completed','completed','completed','running']);
      assert.deepEqual(runs.listActiveAgentRuns(direct.chat.id,ctx).map(x=>x.id),[running.id]);
      assert.equal(runs.latestAgentRun(direct.chat.id,ctx).id,running.id);
    `);
  });

  it("run 收尾后活跃查询变空，最近一条仍是它", () => {
    scenario(`
      runs.transitionAgentRun(run.id,'running',{configSnapshot:snapshot},ctx);
      assert.deepEqual(runs.listActiveAgentRuns(direct.chat.id,ctx).map(x=>x.id),[run.id]);
      for (const input of runs.listAgentRunInputs(run.id,ctx)) runs.markRunInputDelivered(run.id,input.messageId,ctx);
      runs.completeAgentRun(run.id,'done','stop',ctx);
      assert.deepEqual(runs.listActiveAgentRuns(direct.chat.id,ctx),[]);
      assert.equal(runs.latestAgentRun(direct.chat.id,ctx).id,run.id);
    `);
  });

  it("两个窄查询同样按 Project 隔离", () => {
    scenario(`
      for (const action of [()=>runs.listActiveAgentRuns(direct.chat.id,other),()=>runs.latestAgentRun(direct.chat.id,other)]) assert.throws(action,e=>e.code==='not_found');
    `);
  });

  it("对话页 run 视角去掉整段配置快照，只把 sessionFile 提到顶层", () => {
    scenario(`
      const { createTestAccount } = await import('./tests/fixtures/accounts.ts');
      const boundary = await import('./src/server/functions/agent-run.ts');
      const projects = await import('./src/server/functions/project.ts');
      const agentFns = await import('./src/server/functions/agent.ts');
      const chatFns = await import('./src/server/functions/chat.ts');
      const signed = await createTestAccount('state-owner', { email: 'state-'+Date.now()+'@example.test', name: 'state-owner' });
      const headers = signed.headers;
      const owner = { userId: signed.userId, requestId: 'req_state_owner' };
      const stateProject = (await projects.createProjectBoundary({ name: 'State Project' }, headers, 'req_st1')).data;
      const stateProfile = (await agentFns.createAgentProfileBoundary({ name: 'State Agent', persona: 'persona-token', harness: 'pi', model: 'test/model', effort: 'off' }, headers, 'req_st2')).data;
      await agentFns.addProjectMemberBoundary({ projectId: stateProject.id, agentProfileId: stateProfile.id }, headers, 'req_st3');
      const chatId = (await chatFns.createDirectChatBoundary({ projectId: stateProject.id, agentProfileId: stateProfile.id }, headers, 'req_st4')).data.chat.id;
      await chatFns.sendMessageBoundary({ chatId, body: 'first' }, headers, 'req_st5');
      const read = async () => { const state = await boundary.getChatRunStateBoundary({ chatId }, headers, 'req_st6'); assert.equal(state.ok, true); return state.data; };
      const bare = await read();
      assert.equal(bare.latest.status, 'queued');
      assert.deepEqual(bare.active.map((row) => row.id), [bare.latest.id]);
      for (const row of [bare.latest, ...bare.active]) assert.equal('configSnapshot' in row, false);
      assert.equal(bare.latest.sessionFile, undefined);
      const snapshotFor = (sessionId, sessionFile) => ({ provider: 'test', model: 'model', thinking: 'off', tools: ['read'], extensions: ['sprout-extension'], sessionId, sessionFile, cwd: '/tmp', sdkVersion: 'protocol-stub', profile: { id: stateProfile.id, name: stateProfile.name, persona: 'persona-token', harness: 'pi', updatedAt: stateProfile.updatedAt } });
      runs.transitionAgentRun(bare.latest.id, 'running', { configSnapshot: snapshotFor(bare.latest.sessionId, '/tmp/state-session.jsonl') }, owner);
      const withSnapshot = await read();
      assert.equal(withSnapshot.latest.status, 'running');
      assert.equal(withSnapshot.latest.sessionFile, '/tmp/state-session.jsonl');
      assert.deepEqual(withSnapshot.active, [{ id: withSnapshot.latest.id, instanceId: withSnapshot.latest.instanceId, status: 'running', side: 'working', queuedAt: withSnapshot.latest.queuedAt, attention: withSnapshot.latest.attention }]);
      assert.equal(withSnapshot.active[0].attention.awaitingHandling, false);
      assert.equal(Date.parse(withSnapshot.active[0].attention.humanReminderAt) - Date.parse(withSnapshot.active[0].attention.deadlineAt), 1800000);
      assert.equal('configSnapshot' in withSnapshot.latest, false);
      assert.equal(JSON.stringify(withSnapshot).includes('persona-token'), false);
      assert.equal(JSON.stringify(withSnapshot).includes('protocol-stub'), false);
    `);
  });

  it("完成的 run 把工作记录落到数据库，并按 assistant 消息归属", () => {
    scenario(`
      runs.transitionAgentRun(run.id,'running',{configSnapshot:snapshot},ctx);
      const activityStore = await import('./src/server/pi-host/run-activity.ts');
      activityStore.recordRunActivity(run.id,{type:'progress',id:run.id,kind:'tool_start',toolCallId:'call_1',toolName:'bash',activity:{kind:'bash',label:'Bash 命令',detail:'pnpm test',toolName:'bash'}},Date.now());
      const finished = runs.completeAgentRun(run.id,'done','stop',ctx);
      assert.ok(finished.activity, '完成的 run 必须留下工作记录');
      assert.equal(finished.activity.current, null);
      assert.equal(finished.activity.entries.length, 1);
      assert.equal(finished.activity.entries[0].status, 'done');
      const persisted = runs.listAgentRuns(direct.chat.id,ctx)[0];
      assert.deepEqual(persisted.activity, finished.activity);
      const records = runs.listChatRunActivities(direct.chat.id,ctx);
      assert.equal(records.length, 1);
      assert.equal(records[0].runId, finished.id);
      assert.equal(records[0].assistantMessageId, finished.assistantMessageId);
      assert.equal(records[0].activity.entries[0].detail, 'pnpm test');
      assert.equal(activityStore.readRunActivity(run.id), undefined);
    `);
  });

  it("中止的 run 留下记录，但不按消息归属", () => {
    scenario(`
      runs.transitionAgentRun(run.id,'running',{configSnapshot:snapshot},ctx);
      const activityStore = await import('./src/server/pi-host/run-activity.ts');
      activityStore.recordRunActivity(run.id,{type:'progress',id:run.id,kind:'tool_start',toolCallId:'call_1',toolName:'bash',activity:{kind:'bash',label:'Bash 命令',detail:'pnpm test',toolName:'bash'}},Date.now());
      runs.abortAgentRun(run.id,ctx);
      const aborted = runs.listAgentRuns(direct.chat.id,ctx)[0];
      assert.ok(aborted.activity, '中止的 run 也要留下已经发生的步骤');
      assert.equal(aborted.activity.entries[0].status, 'error');
      assert.equal(aborted.activity.entries[0].finishedAt !== undefined, true);
      assert.equal(runs.listChatRunActivities(direct.chat.id,ctx).length, 0);
    `);
  });

  it("外层事务回滚后内存快照仍在，重试收尾能落库", () => {
    scenario(`
      runs.transitionAgentRun(run.id,'running',{configSnapshot:snapshot},ctx);
      const activityStore = await import('./src/server/pi-host/run-activity.ts');
      activityStore.recordRunActivity(run.id,{type:'progress',id:run.id,kind:'tool_start',toolCallId:'call_1',toolName:'bash',activity:{kind:'bash',label:'Bash 命令',detail:'pnpm test',toolName:'bash'}},Date.now());
      assert.throws(
        () =>
          sqlite
            .transaction(() => {
              runs.completeAgentRun(run.id,'done','stop',ctx);
              throw new Error('outer rollback');
            })
            .immediate(),
        /outer rollback/,
      );
      assert.ok(activityStore.readRunActivity(run.id), '回滚后内存快照必须还在');
      assert.equal(runs.listAgentRuns(direct.chat.id,ctx)[0].status, 'running');
      assert.equal(runs.listAgentRuns(direct.chat.id,ctx)[0].activity, undefined);
      runs.completeAgentRun(run.id,'done','stop',ctx);
      assert.ok(runs.listAgentRuns(direct.chat.id,ctx)[0].activity, '重试收尾应重新落库');
      assert.equal(activityStore.readRunActivity(run.id), undefined);
    `);
  });

  it("宿主关闭时中断的 run 也落库工作记录", () => {
    scenario(`
      runs.transitionAgentRun(run.id,'running',{configSnapshot:snapshot},ctx);
      const activityStore = await import('./src/server/pi-host/run-activity.ts');
      activityStore.recordRunActivity(run.id,{type:'progress',id:run.id,kind:'tool_start',toolCallId:'call_1',toolName:'bash',activity:{kind:'bash',label:'Bash 命令',detail:'pnpm test',toolName:'bash'}},Date.now());
      activityStore.recordRunActivity(run.id,{type:'progress',id:run.id,kind:'text_delta',text:'停机前的说明'},Date.now());
      runs.interruptActiveAgentRuns(activityStore.readRunReplyText);
      const messages = dm.listMessages(run.chatId,ctx);
      assert.equal(messages.length,2);
      assert.equal(messages[1].body,'停机前的说明');
      const interrupted = runs.listAgentRuns(direct.chat.id,ctx)[0];
      assert.equal(interrupted.status, 'interrupted');
      assert.equal(interrupted.errorCode, 'host_stopping');
      assert.ok(interrupted.activity, '中断的 run 也要留下已经发生的步骤');
      assert.equal(interrupted.activity.entries[0].status, 'error');
      assert.equal(activityStore.readRunActivity(run.id), undefined);
    `);
  });

  it("四种有文本终态都以回复流正文为准，落库 activity 不含运行中字段", () => {
    scenario(`
      const activityStore = await import('./src/server/pi-host/run-activity.ts');
      const statuses = ['completed','failed','aborted','interrupted'];
      for (const status of statuses) {
        const current = runs.listAgentRuns(direct.chat.id,ctx).at(-1);
        runs.transitionAgentRun(current.id,'running',{configSnapshot:{...snapshot,sessionId:current.sessionId}},ctx);
        activityStore.recordRunActivity(current.id,{type:'progress',id:current.id,kind:'tool_start',toolCallId:'call_1',toolName:'bash',activity:{kind:'bash',label:'Bash 命令',detail:'pnpm test',toolName:'bash'}},Date.now());
        const streamed = '回复流正文-' + status;
        activityStore.recordRunActivity(current.id,{type:'progress',id:current.id,kind:'text_delta',text:streamed},Date.now());
        const settled = status === 'completed'
          ? runs.completeAgentRun(current.id,'runner 兜底','stop',ctx)
          : status === 'aborted'
            ? runs.abortAgentRun(current.id,ctx,'runner 兜底')
            : runs.settleAgentRun(current.id,{status,reply:'runner 兜底',...(status === 'failed' ? {errorCode:'test_error',errorMessage:'工具失败'} : {errorCode:'host_stopping',errorMessage:'宿主正在关闭'})},ctx);
        const messages = dm.listMessages(current.chatId,ctx);
        assert.equal(messages.at(-1).body,streamed);
        assert.equal(settled.assistantMessageId,messages.at(-1).id);
        assert.ok(settled.activity);
        assert.equal('responseStream' in settled.activity,false);
        assert.equal('latestKind' in settled.activity,false);
        assert.equal('responseStream' in JSON.parse(JSON.stringify(settled.activity)),false);
        assert.equal(activityStore.readRunActivity(current.id),undefined);
        if (status !== 'interrupted') send('next input for ' + status);
      }
    `);
  });

  it("回复流为空时 runner 文本兜底，保留正文中的普通 HTML 注释", () => {
    scenario(`
      const marker = '兜底说明\\n<!-- 示例 -->';
      runs.transitionAgentRun(run.id,'running',{configSnapshot:snapshot},ctx);
      runs.settleAgentRun(run.id,{status:'failed',errorCode:'test_error',errorMessage:'失败',reply:marker},ctx);
      const messages = dm.listMessages(run.chatId,ctx);
      assert.equal(messages.length,2);
      assert.equal(messages[1].body,marker);
    `);
  });

  it("收尾最终消息与活动回复流快照逐字一致，活动只留工具步骤", () => {
    scenario(`
      const activityStore = await import('./src/server/pi-host/run-activity.ts');
      runs.transitionAgentRun(run.id,'running',{configSnapshot:snapshot},ctx);
      const at = Date.now();
      activityStore.recordRunActivity(run.id,{type:'progress',id:run.id,kind:'tool_start',toolCallId:'call_1',toolName:'bash',activity:{kind:'bash',label:'Bash 命令',detail:'pnpm test',toolName:'bash'}},at);
      activityStore.recordRunActivity(run.id,{type:'progress',id:run.id,kind:'text_delta',text:'第一块\\n'},at+1);
      activityStore.recordRunActivity(run.id,{type:'progress',id:run.id,kind:'text_end',text:'第一块'},at+2);
      activityStore.recordRunActivity(run.id,{type:'progress',id:run.id,kind:'text_delta',text:'  \\n  '},at+3);
      activityStore.recordRunActivity(run.id,{type:'progress',id:run.id,kind:'text_end',text:'  \\n  '},at+4);
      activityStore.recordRunActivity(run.id,{type:'progress',id:run.id,kind:'text_delta',text:'第二块'},at+5);
      activityStore.recordRunActivity(run.id,{type:'progress',id:run.id,kind:'text_end',text:'第二块'},at+6);
      const preview = activityStore.readRunActivity(run.id);
      assert.equal(preview.responseStream.text,'第一块\\n\\n第二块');
      assert.equal(preview.latestKind,'response_stream');
      const done = runs.completeAgentRun(run.id,'runner 兜底正文','stop',ctx,[]);
      const final = dm.listMessages(run.chatId,ctx).at(-1);
      assert.equal(final.body, preview.responseStream.text);
      assert.equal(done.assistantMessageId, final.id);
      assert.equal(done.activity.entries.length,1);
      assert.equal(done.activity.entries.some((entry)=>entry.kind==='assistant'),false);
      assert.equal('responseStream' in done.activity,false);
      assert.equal('latestKind' in done.activity,false);
      assert.equal(activityStore.readRunActivity(run.id),undefined);
    `);
  });

  it("同一小助理 DM 双侧独立运行，工作回复只进入对应记录并回传一次", () => {
    scenario(`
      const { dispatchAssistantWork, relayAssistantWork } = await import('./src/domain/assistant-dispatch.ts');
      const helper = agents.getAgentProfile(project.leadProfileId,ctx);
      const room = dm.createDirectChat(project.id,helper.id,ctx).chat;
      const say = (body) => dm.sendMessage(room.id,{senderKind:'human',senderId:ctx.userId,body},ctx);
      const configFor = (row) => ({...snapshot,sessionId:row.sessionId,profile:{...snapshot.profile,id:helper.id}});
      say('交办');
      const talk = runs.latestAgentRun(room.id,ctx,'chat');
      runs.transitionAgentRun(talk.id,'running',{configSnapshot:configFor(talk)},ctx);
      const sent = dispatchAssistantWork(talk.id,'整理待办',ctx);
      assert.deepEqual(dispatchAssistantWork(talk.id,'整理待办',ctx),sent);
      const work = runs.getAgentRun(sent.runId,ctx);
      assert.equal(work.instanceId,talk.instanceId);
      assert.equal(work.sessionId,work.instanceId);
      assert.equal(talk.sessionId,talk.instanceId+'-chat');
      assert.equal(work.side,'working');
      assert.equal(work.originRunId,talk.id);
      runs.transitionAgentRun(work.id,'running',{configSnapshot:configFor(work)},ctx);
      const input = runs.firstPendingRunInput(work.id,ctx).message;
      runs.markAssistantWorkInputAdmitted(work.id,input.id);
      assert.equal(runs.firstPendingRunInput(work.id,ctx),undefined);
      runs.markRunInputDelivered(work.id,input.id,ctx);
      const second = dispatchAssistantWork(talk.id,'整理发布说明',ctx);
      assert.notEqual(second.runId,sent.runId);
      assert.equal(runs.getAgentRun(second.runId,ctx).status,'queued');
      assert.ok(!runs.queuedRunWork().some(({run})=>run.id===second.runId));
      say('工作时继续对话');
      assert.equal(runs.listActiveAgentRuns(room.id,ctx,'chat')[0].id,talk.id);
      assert.equal(runs.listActiveAgentRuns(room.id,ctx,'working')[0].id,work.id);
      const settled = runs.completeAgentRun(work.id,'工作侧答复','stop',ctx);
      assert.equal(settled.assistantMessageId,undefined);
      const record = runs.listChatRunActivities(room.id,ctx).find((record) => record.runId===work.id);
      assert.equal(record.originRunId,talk.id);
      assert.equal(record.activity.responseStream.text,'工作侧答复');
      assert.equal(dm.listMessages(room.id,ctx).some((message)=>message.body.includes('工作侧答复')),false);
      const { db } = await import('./src/db/index.ts');
      const { agentRun } = await import('./src/db/schema.ts');
      const { eq } = await import('drizzle-orm');
      relayAssistantWork(db.select().from(agentRun).where(eq(agentRun.id,work.id)).get(),'重复',new Date());
      const internal = () => sqlite.prepare("select count(*) n from message where chat_id=? and sender_kind='assistant_work_input' and sender_id=?").get(room.id,work.id).n;
      assert.equal(internal(),1);
      assert.equal(runs.pendingRunInputs(talk.id,ctx).filter((input)=>input.senderKind==='assistant_work_input').length,1);
      runs.completeAgentRun(talk.id,'对话侧答复','stop',ctx);
      const next = runs.listActiveAgentRuns(room.id,ctx,'chat')[0];
      assert.ok(next);
      assert.notEqual(next.id,talk.id);
      assert.equal(next.sessionId,talk.sessionId);
      assert.equal(internal(),1);
    `);
  });

  it("工作侧 origin run 完成后登记代际并按工作侧计划摘要", () => {
    scenario(`
      const { dispatchAssistantWork } = await import('./src/domain/assistant-dispatch.ts');
      const { buildPiRequestUsageReport } = await import('./src/contracts/pi-request-usage.ts');
      const { recordPiRequestUsage } = await import('./src/domain/pi-request-usage.ts');
      const helper = agents.getAgentProfile(project.leadProfileId,ctx);
      const room = dm.createDirectChat(project.id,helper.id,ctx).chat;
      dm.sendMessage(room.id,{senderKind:'human',senderId:ctx.userId,body:'交办工作'},ctx);
      const talk = runs.latestAgentRun(room.id,ctx,'chat');
      const configFor = (row) => ({...snapshot,sessionId:row.sessionId,profile:{...snapshot.profile,id:helper.id}});
      runs.transitionAgentRun(talk.id,'running',{configSnapshot:configFor(talk)},ctx);
      const sent = dispatchAssistantWork(talk.id,'整理待办',ctx);
      const work = runs.getAgentRun(sent.runId,ctx);
      assert.equal(work.originRunId,talk.id);
      runs.transitionAgentRun(work.id,'running',{configSnapshot:configFor(work)},ctx);
      const input = runs.firstPendingRunInput(work.id,ctx).message;
      runs.markAssistantWorkInputAdmitted(work.id,input.id);
      runs.markRunInputDelivered(work.id,input.id,ctx);
      const messageId = 'msg_work_reply';
      sqlite.prepare("INSERT INTO message(id,chat_id,sender_kind,sender_id,body,created_at) VALUES (?,?,'agent',?,?,?)").run(messageId,room.id,helper.id,'工作侧答复',Math.floor(Date.now()/1000));
      const report = buildPiRequestUsageReport({
        turnIndex:1, requestIndex:1, assistantMessageId:messageId,
        provider:'local-fixture', model:'local/model', requestedAt:Date.now()-1000,
        stopReason:'stop',
        usage:{input:100000,output:20,cacheRead:0,cacheWrite:0,totalTokens:100020},
        catalogPriced:false,
      });
      recordPiRequestUsage(work.id,[report],new Date());
      const settled = runs.completeAgentRun(work.id,'工作侧答复','stop',ctx);
      assert.equal(settled.status,'completed');
      const generation = sqlite.prepare("SELECT session_id, session_file FROM agent_session_generation WHERE instance_id=? AND side='working'").get(work.instanceId);
      assert.equal(generation.session_id,work.sessionId);
      assert.equal(generation.session_file,configFor(work).sessionFile);
      const schedule = sqlite.prepare("SELECT state, reply_run_id, input_tokens FROM session_summary_schedule WHERE instance_id=? AND side='working'").get(work.instanceId);
      assert.equal(schedule.state,'scheduled');
      assert.equal(schedule.reply_run_id,work.id);
      assert.equal(schedule.input_tokens,100000);
    `);
  });

  it("工作侧阻塞提问先回传，审批答案回到工作侧，恢复不重复回传", () => {
    scenario(`
      const { dispatchAssistantWork } = await import('./src/domain/assistant-dispatch.ts');
      const approvals = await import('./src/domain/approval-card.ts');
      const helper = agents.getAgentProfile(project.leadProfileId,ctx);
      const room = dm.createDirectChat(project.id,helper.id,ctx).chat;
      dm.sendMessage(room.id,{senderKind:'human',senderId:ctx.userId,body:'整理文档'},ctx);
      const talk = runs.latestAgentRun(room.id,ctx,'chat');
      const start = (row) => runs.transitionAgentRun(row.id,'running',{configSnapshot:{...snapshot,sessionId:row.sessionId}},ctx);
      start(talk);
      const dispatched = dispatchAssistantWork(talk.id,'整理待定文档',ctx);
      const later = dispatchAssistantWork(talk.id,'整理已确认文档',ctx);
      const work = runs.getAgentRun(dispatched.runId,ctx);
      start(work);
      const card = approvals.createApprovalCard(project.id,{
        kind:'blocking',title:'请确认发布目标',questions:[{id:'destination',type:'short_text',html:'<p>发到哪里？</p>'}],
      },{...ctx,agent:{agentProfileId:helper.id,instanceId:work.instanceId,runId:work.id}});
      const waiting = runs.pendingRunInputs(talk.id,ctx).filter((input)=>input.senderKind==='assistant_work_input');
      assert.equal(waiting.length,1);
      assert.match(waiting[0].text,/需要 Human 回答/);
      assert.match(waiting[0].text,/请确认发布目标/);
      approvals.submitApprovalAnswer({cardId:card.cardId,expectedRevision:0,answers:[{questionId:'destination',value:'发布到 Project'}]},ctx);
      const routed = sqlite.prepare("select distinct r.side from agent_run_input i join agent_run r on r.id=i.run_id join approval_delivery d on d.message_id=i.message_id where d.card_id=?").all(card.cardId);
      assert.deepEqual(routed,[{side:'working'}]);
      runs.recoverAgentRuns();
      assert.equal(runs.getAgentRun(work.id,ctx).status,'interrupted');
      assert.equal(runs.getAgentRun(later.runId,ctx).status,'queued');
      assert.equal(sqlite.prepare("select count(*) n from message where chat_id=? and sender_id=? and sender_kind='assistant_work_input'").get(room.id,work.id).n,1);
      assert.equal(runs.listActiveAgentRuns(room.id,ctx,'chat').length,1);
    `);
  });

  it("历史落库 activity 的旧 assistant 条目原样保留，不迁移不过滤", () => {
    scenario(`
      runs.transitionAgentRun(run.id,'running',{configSnapshot:snapshot},ctx);
      const done = runs.completeAgentRun(run.id,'done','stop',ctx);
      const legacy = { current:null, entries:[{id:'assistant:1',kind:'assistant',label:'中间说明',detail:'旧说明',toolName:'assistant',startedAt:new Date().toISOString(),status:'done'}], updatedAt:new Date().toISOString() };
      sqlite.prepare('UPDATE agent_run SET activity=? WHERE id=?').run(JSON.stringify(legacy),run.id);
      assert.deepEqual(runs.getAgentRun(run.id,ctx).activity,legacy);
      const record = runs.listChatRunActivities(direct.chat.id,ctx).find((item)=>item.runId===done.id);
      assert.equal(record.activity.entries[0].kind,'assistant');
      assert.equal(record.activity.entries[0].detail,'旧说明');
      assert.equal('responseStream' in record.activity,false);
      assert.equal('latestKind' in record.activity,false);
    `);
  });
});

describe("回复流 run-activity", () => {
  it("聚合多块文本与流式未完成文本，过滤空块，并按事件切换 latestKind", () => {
    const runId = `run-reply-stream-${Date.now()}`;
    const at = 1_700_000_000_000;
    try {
      recordRunActivity(
        runId,
        { type: "progress", id: runId, kind: "text_delta", text: "第一块 " },
        at,
      );
      let activity = readRunActivity(runId);
      expect(activity?.entries).toEqual([]);
      expect(activity?.responseStream?.text).toBe("第一块");
      expect(activity?.latestKind).toBe("response_stream");
      expect(readRunReplyText(runId)).toBe("第一块");

      recordRunActivity(
        runId,
        { type: "progress", id: runId, kind: "text_end", text: "第一块 " },
        at + 1,
      );
      recordRunActivity(
        runId,
        { type: "progress", id: runId, kind: "text_end", text: "   " },
        at + 2,
      );
      recordRunActivity(
        runId,
        {
          type: "progress",
          id: runId,
          kind: "tool_start",
          toolCallId: "call_1",
          toolName: "bash",
          activity: { kind: "bash", label: "Bash 命令", detail: "pnpm test", toolName: "bash" },
        },
        at + 3,
      );
      activity = readRunActivity(runId);
      expect(activity?.latestKind).toBe("activity");
      expect(activity?.responseStream?.text).toBe("第一块");
      expect(activity?.entries).toHaveLength(1);
      expect(activity?.entries.some((entry) => entry.kind === "assistant")).toBe(false);

      recordRunActivity(
        runId,
        {
          type: "progress",
          id: runId,
          kind: "text_delta",
          text: "\n第二块",
        },
        at + 4,
      );
      expect(readRunReplyText(runId)).toBe("第一块\n\n第二块");
      activity = readRunActivity(runId);
      expect(activity?.latestKind).toBe("response_stream");
      expect(activity?.responseStream?.text).toBe("第一块\n\n第二块");

      recordRunActivity(
        runId,
        { type: "progress", id: runId, kind: "text_delta", text: "文本" },
        at + 5,
      );
      expect(readRunReplyText(runId)).toBe("第一块\n\n第二块文本");
      recordRunActivity(
        runId,
        {
          type: "progress",
          id: runId,
          kind: "text_end",
          text: "第二块文本",
        },
        at + 6,
      );
      expect(readRunReplyText(runId)).toBe("第一块\n\n第二块文本");
      activity = readRunActivity(runId);
      expect(activity?.responseStream?.updatedAt).toBe(new Date(at + 5).toISOString());

      const settled = settleRunActivity(runId, "completed", at + 7);
      expect(settled).toBeDefined();
      expect(settled?.entries.some((entry) => entry.kind === "assistant")).toBe(false);
      expect(settled && "responseStream" in settled).toBe(false);
      expect(settled && "latestKind" in settled).toBe(false);
    } finally {
      clearRunActivity(runId);
    }
  });

  it("空白输入或空文本不产生回复流，也不算最新活动", () => {
    const runId = `run-reply-stream-empty-${Date.now()}`;
    try {
      recordRunActivity(runId, { type: "progress", id: runId, kind: "text_delta", text: "   " }, 1);
      expect(readRunActivity(runId)).toBeUndefined();
      expect(readRunReplyText(runId)).toBeUndefined();
      recordRunActivity(runId, { type: "progress", id: runId, kind: "text_delta", text: "\n " }, 2);
      expect(readRunActivity(runId)).toBeUndefined();
      expect(readRunReplyText(runId)).toBeUndefined();
      expect(settleRunActivity(runId, "failed", 3)).toBeUndefined();
    } finally {
      clearRunActivity(runId);
    }
  });
});
