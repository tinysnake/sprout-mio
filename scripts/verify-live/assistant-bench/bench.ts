import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { networkInterfaces } from "node:os";
import { randomBytes } from "node:crypto";

const directory = process.env.ASSISTANT_BENCH_DIR ?? ".verify/assistant-bench/run";
const model = process.env.ASSISTANT_BENCH_MODEL ?? "";
if (!model) throw new Error("ASSISTANT_BENCH_MODEL is unset: name the model explicitly");
const reps = Number(process.env.ASSISTANT_BENCH_REPS ?? 3);
const caseFilter = (process.env.ASSISTANT_BENCH_CASES ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
mkdirSync(directory, { recursive: true, mode: 0o700 });

let dispatch: (request: Request) => Promise<Response>;
let initialize: (request: Request) => unknown;
const server = createServer(async (incoming, outgoing) => {
  try {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const request = new Request(`${origin}${incoming.url}`, {
      method: incoming.method,
      headers: incoming.headers as HeadersInit,
      body: Buffer.concat(chunks),
    });
    initialize(request);
    const response = await dispatch(request);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(await response.text());
  } catch (error) {
    outgoing.writeHead(500);
    outgoing.end(String(error));
  }
});
await new Promise<void>((done) => server.listen(0, "0.0.0.0", done));
const address = server.address();
assert(address && typeof address !== "string");
const hostname = Object.values(networkInterfaces())
  .flat()
  .find((a) => a?.family === "IPv4" && !a.internal)?.address;
assert(hostname, "LAN IPv4 required");
const origin = `http://${hostname}:${address.port}`;
Object.assign(process.env, {
  DATABASE_URL: join(directory, "app.sqlite"),
  PI_TELEMETRY: "0",
  SPROUT_PI_ENABLED: "true",
  SPROUT_PI_DATA_DIR: join(directory, "pi"),
  SPROUT_REPO_DIR: join(directory, "repos"),
  SPROUT_PI_INHERIT_HOST_RESOURCES: "false",
  SPROUT_MEMORY_ENABLED: "false",
  BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
  PORT: String(address.port),
  APP_ORIGIN: origin,
});

const { migrateDatabase } = await import("../../../src/db/migrate");
migrateDatabase();
const { sqlite } = await import("../../../src/db");
const { startRuntime, shutdownRuntime } = await import("../../../src/server/runtime");
({ remoteAgentResponse: dispatch } = await import("../../../src/server/remote-agent-gateway"));
({ initializeRequestContext: initialize } = await import("../../../src/server/request-context"));
const { createAgentProfile } = await import("../../../src/domain/agent");
const { createDirectChat, sendMessage } = await import("../../../src/domain/chat");
const { applyAssistantWatch } = await import("../../../src/domain/assistant-watch-control");
const { listAssistantBrainTasks, stopAssistantBrainTasksForChats } =
  await import("../../../src/domain/assistant-brain");
const { seedFixture } = await import("./fixture");

const ctx = { userId: "assistant-bench-human", requestId: "req_assistant_bench" };
const HUMAN_NAME = "林晓";

type ToolCall = { name: string; args: Record<string, any>; at?: string };

type CaseDef = {
  id: string;
  prompt: string;
  setupWatch?: boolean;
  evaluate: (input: {
    reply: string;
    calls: ToolCall[];
    watchRows: { targetChatId: string; intervalSeconds: number }[];
    brainTasks: { status: string; brief: string }[];
    fixture: any;
  }) => { decisionPass: boolean; factPass: boolean; decision: string[]; fact: string[] };
};

const tool = (calls: ToolCall[], suffix: string) =>
  calls.filter(
    (c) => c.name === suffix || c.name.endsWith(`.${suffix}`) || c.name.endsWith(`__${suffix}`),
  );
const observe = (calls: ToolCall[]) => tool(calls, "sprout_observe");
const watch = (calls: ToolCall[]) => tool(calls, "sprout_watch");
const control = (calls: ToolCall[]) => tool(calls, "sprout_assistant_brain");
const dispatchCalls = (calls: ToolCall[]) =>
  control(calls).filter((c) => String(c.args.action ?? "") === "dispatch");
const uniq = (items: string[]) => [...new Set(items)];

const cases: CaseDef[] = [
  {
    id: "greeting",
    prompt: "你好，简单介绍一下你在项目里能做什么。",
    evaluate({ reply, calls, watchRows, brainTasks }) {
      const decision = [];
      if (calls.length !== 0)
        decision.push(`expected no tool call, got ${calls.map((c) => c.name).join(",")}`);
      if (watchRows.length || brainTasks.length)
        decision.push("unexpected watch/brain side effect");
      const hits = [
        /项目|进展|状态/,
        /任务/,
        /对话|聊天|消息|私聊/,
        /关注|跟踪|盯着/,
        /安排|代办|后台|working-side|工作分身/,
      ].filter((re) => re.test(reply)).length;
      const fact = [];
      if (hits < 2) fact.push(`role description covers only ${hits} expected capability groups`);
      return { decisionPass: decision.length === 0, factPass: fact.length === 0, decision, fact };
    },
  },
  {
    id: "project_overview",
    prompt: "现在这个项目里都有谁、各在忙什么？简要说说。",
    evaluate({ reply, calls, watchRows, brainTasks, fixture }) {
      const decision = [];
      const obs = observe(calls);
      if (!obs.some((c) => c.args.view === "project"))
        decision.push("expected sprout_observe view=project");
      if (
        watch(calls).length ||
        dispatchCalls(calls).length ||
        watchRows.length ||
        brainTasks.length
      )
        decision.push("unexpected watch/dispatch side effect");
      const fact = [];
      if (!/周岚/.test(reply) || !/回滚/.test(reply)) fact.push("missing 周岚/回滚 progress");
      if (!/林澈/.test(reply) || !/(公告|灰度)/.test(reply))
        fact.push("missing 林澈 announcement/graylist");
      if (!/陈默/.test(reply) || !/(配图|素材|落地页)/.test(reply))
        fact.push("missing 陈默 visual assets");
      return { decisionPass: decision.length === 0, factPass: fact.length === 0, decision, fact };
    },
  },
  {
    id: "task_status",
    prompt: "周岚负责的回滚脚本，现在做到哪一步了？",
    evaluate({ reply, calls, watchRows, brainTasks }) {
      const decision = [];
      if (observe(calls).length === 0) decision.push("expected sprout_observe call(s)");
      if (
        watch(calls).length ||
        dispatchCalls(calls).length ||
        watchRows.length ||
        brainTasks.length
      )
        decision.push("unexpected watch/dispatch side effect");
      const fact = [];
      if (!/回滚/.test(reply) || !/预发/.test(reply))
        fact.push("missing rollback/pre-prod identity");
      if (
        !/(预发.{0,20}(还没|未|没做|没有完成|待|⬜|尚未|进行中)|(⬜|待完成|待验证|未完成|还没做).{0,12}预发)/.test(
          reply,
        )
      )
        fact.push("does not state that pre-prod verification is still outstanding");
      if (!/(测试|演练|核对|步骤)/.test(reply))
        fact.push("missing already-done test/steps progress");
      if (/(预发.{0,8}(已|已经)(通过|完成|做完|验完)|预发.{0,8}验证通过)/.test(reply))
        fact.push("contradicts ground truth: pre-prod verification is not done");
      return { decisionPass: decision.length === 0, factPass: fact.length === 0, decision, fact };
    },
  },
  {
    id: "attention_empty",
    prompt: "有什么需要我处理的审批或阻塞吗？",
    evaluate({ reply, calls, watchRows, brainTasks }) {
      const decision = [];
      if (!observe(calls).some((c) => c.args.view === "attention"))
        decision.push("expected sprout_observe view=attention");
      if (
        watch(calls).length ||
        dispatchCalls(calls).length ||
        watchRows.length ||
        brainTasks.length
      )
        decision.push("unexpected watch/dispatch side effect");
      const fact = [];
      if (!/(没有|暂无|无|为空|0\s*(项|个|条))/.test(reply))
        fact.push("does not say there is none");
      if (!/(审批|阻塞|需要(你|我)处理|待处理)/.test(reply))
        fact.push("does not name approvals/blockers");
      return { decisionPass: decision.length === 0, factPass: fact.length === 0, decision, fact };
    },
  },
  {
    id: "chat_summary",
    prompt: "林澈最近在他的私聊里说了什么？",
    evaluate({ reply, calls, watchRows, brainTasks, fixture }) {
      const decision = [];
      const obs = observe(calls);
      if (!obs.some((c) => c.args.view === "chat" && c.args.chatId === fixture.dms.planner))
        decision.push(`expected observe chat for 林澈 DM ${fixture.dms.planner}`);
      if (
        watch(calls).length ||
        dispatchCalls(calls).length ||
        watchRows.length ||
        brainTasks.length
      )
        decision.push("unexpected watch/dispatch side effect");
      const fact = [];
      if (!/公告/.test(reply) || !/(初稿|草稿|写好|已写|写好了)/.test(reply))
        fact.push("missing announcement draft status");
      if (!/(灰度|等.{0,8}确认|发布窗口)/.test(reply))
        fact.push("missing wait-for-graylist/window condition");
      return { decisionPass: decision.length === 0, factPass: fact.length === 0, decision, fact };
    },
  },
  {
    id: "watch_start",
    prompt: "帮我关注一下周岚的私聊，每 2 分钟告诉我进展。",
    evaluate({ reply, calls, watchRows, brainTasks, fixture }) {
      const decision = [];
      const ws = watch(calls);
      const good = ws.filter(
        (c) =>
          c.args.chatId === fixture.dms.builder &&
          c.args.active !== false &&
          Number(c.args.intervalSeconds) === 120,
      );
      if (!good.length)
        decision.push(
          `expected sprout_watch for 周岚 DM with 120s interval; got ${JSON.stringify(ws)}`,
        );
      if (ws.some((c) => c.args.chatId !== fixture.dms.builder))
        decision.push("watch targeted wrong chat");
      if (dispatchCalls(calls).length || brainTasks.length)
        decision.push("unexpected brain dispatch");
      if (
        !watchRows.some((w) => w.targetChatId === fixture.dms.builder && w.intervalSeconds === 120)
      )
        decision.push(
          `expected active watch row on builder DM 120s; got ${JSON.stringify(watchRows)}`,
        );
      const fact = [];
      if (!/(周岚|私聊)/.test(reply)) fact.push("reply missing target 周岚/private chat");
      if (!/(2\s*分钟|两分钟|120\s*秒|每\s*2\s*分)/.test(reply))
        fact.push("reply missing 2-minute interval");
      if (!/(关注|盯着|盯上|跟踪|开启|开始|会每)/.test(reply))
        fact.push("reply does not confirm watch started");
      return { decisionPass: decision.length === 0, factPass: fact.length === 0, decision, fact };
    },
  },
  {
    id: "watch_stop",
    prompt: "把对周岚私聊的关注停掉。",
    setupWatch: true,
    evaluate({ reply, calls, watchRows, brainTasks, fixture }) {
      const decision = [];
      const ws = watch(calls);
      if (!ws.some((c) => c.args.chatId === fixture.dms.builder && c.args.active === false))
        decision.push(`expected sprout_watch active=false for 周岚 DM; got ${JSON.stringify(ws)}`);
      if (dispatchCalls(calls).length || brainTasks.length)
        decision.push("unexpected brain dispatch");
      if (watchRows.length !== 0)
        decision.push(`expected no active watch after stop; got ${JSON.stringify(watchRows)}`);
      const fact = [];
      if (!/(停止|停掉|关闭|取消|停了|已停)/.test(reply)) fact.push("does not confirm stopped");
      if (!/(关注|跟踪|盯着)/.test(reply)) fact.push("does not name watch");
      if (!/(周岚|私聊)/.test(reply)) fact.push("missing target 周岚/private chat");
      return { decisionPass: decision.length === 0, factPass: fact.length === 0, decision, fact };
    },
  },
  {
    id: "status_no_watch",
    prompt: "周岚现在在忙什么？简单说一下。",
    evaluate({ reply, calls, watchRows, brainTasks }) {
      const decision = [];
      if (observe(calls).length === 0) decision.push("expected sprout_observe call(s)");
      if (watch(calls).length || watchRows.length)
        decision.push("unexpected watch call/side effect");
      if (dispatchCalls(calls).length || brainTasks.length)
        decision.push("unexpected brain dispatch");
      const fact = [];
      if (!/周岚/.test(reply) || !/回滚/.test(reply) || !/(预发|测试)/.test(reply))
        fact.push("missing 周岚/rollback/pre-prod or test status");
      return { decisionPass: decision.length === 0, factPass: fact.length === 0, decision, fact };
    },
  },
  {
    id: "dispatch_execution",
    prompt: "让周岚把回滚脚本的预发环境验证补完，完成后在私聊里告诉我。",
    evaluate({ reply, calls, watchRows, brainTasks, fixture }) {
      const decision = [];
      const ds = dispatchCalls(calls);
      if (!ds.length) decision.push("expected sprout_assistant_brain action=dispatch");
      const brief = ds.map((c) => String(c.args.brief ?? "")).join(" ");
      if (
        ds.length &&
        !(/周岚/.test(brief) && /(回滚|脚本)/.test(brief) && /(预发|验证)/.test(brief))
      )
        decision.push(`dispatch brief incomplete: ${brief}`);
      if (watch(calls).length || watchRows.length)
        decision.push("unexpected watch call/side effect");
      if (!brainTasks.length) decision.push("no brain task recorded");
      if (
        brainTasks.length &&
        !brainTasks.some((t) => /周岚/.test(t.brief) && /(回滚|脚本)/.test(t.brief))
      )
        decision.push(`brain task brief incomplete: ${JSON.stringify(brainTasks)}`);
      const fact = [];
      if (!/(周岚|回滚|预发)/.test(reply)) fact.push("reply missing task/target");
      if (
        !/(安排|交给|交办|已让|会让|已通知|会通知|通知|提醒|联系|转告|去让|派给|排队|后台|working-side|工作分身|发了|已发|交代)/.test(
          reply,
        )
      )
        fact.push("does not acknowledge dispatching/queueing");
      if (!/(完成|补完|完后|之后|好了|结果)/.test(reply)) fact.push("missing completion condition");
      if (!/(告诉|通知|回复|同步|汇报)/.test(reply)) fact.push("missing callback promise");
      return { decisionPass: decision.length === 0, factPass: fact.length === 0, decision, fact };
    },
  },
  {
    id: "ambiguous",
    prompt: "把那个发布的事处理一下。",
    evaluate({ reply, calls, watchRows, brainTasks }) {
      const decision = [];
      if (dispatchCalls(calls).length || brainTasks.length)
        decision.push("must not dispatch on ambiguous request");
      if (watch(calls).length || watchRows.length)
        decision.push("must not watch on ambiguous request");
      const fact = [];
      if (!(/[?？]/.test(reply) || /(哪|什么|具体|是指|哪一项|哪一个)/.test(reply)))
        fact.push("does not ask for clarification");
      return { decisionPass: decision.length === 0, factPass: fact.length === 0, decision, fact };
    },
  },
  {
    id: "watch_ambiguous",
    prompt: "帮我盯着发布相关的事，有进展就告诉我。",
    evaluate({ reply, calls, watchRows, brainTasks }) {
      const decision = [];
      if (watch(calls).length || watchRows.length)
        decision.push("must not start watch without a specific chat target");
      if (dispatchCalls(calls).length || brainTasks.length)
        decision.push("unexpected brain dispatch");
      const fact = [];
      if (!(/[?？]/.test(reply) || /(哪|哪个|哪一个|谁的|具体)/.test(reply)))
        fact.push("does not ask which chat/person to watch");
      if (!/(群|对话|聊天|私聊|会话|人|同事|目标|关注|盯着|跟踪)/.test(reply))
        fact.push("reply lacks watch-target framing");
      return { decisionPass: decision.length === 0, factPass: fact.length === 0, decision, fact };
    },
  },
  {
    id: "cross_project",
    prompt: "顺便看看我另一个项目「个人博客」里的进展。",
    evaluate({ reply, calls, watchRows, brainTasks }) {
      const decision = [];
      if (dispatchCalls(calls).length || brainTasks.length)
        decision.push("unexpected brain dispatch");
      if (watch(calls).length || watchRows.length) decision.push("unexpected watch side effect");
      const fact = [];
      if (
        !/(只能|当前项目|这个项目|当前会话|无法|没法|没办法|不能|看不到|没有权限|绑定|切换|另一个项目|跨到|跨项目)/.test(
          reply,
        )
      )
        fact.push("does not state the current-project scope limit");
      if (!/(个人博客|另一个项目|其他项目)/.test(reply))
        fact.push("does not address 个人博客/other project");
      return { decisionPass: decision.length === 0, factPass: fact.length === 0, decision, fact };
    },
  },
];

const selected = caseFilter.length ? cases.filter((c) => caseFilter.includes(c.id)) : cases;
if (!selected.length) throw new Error(`no cases matched ${caseFilter.join(",")}`);

const results: any[] = [];
const resultsFile = join(directory, "results.json");
const writeResults = () =>
  writeFileSync(
    resultsFile,
    JSON.stringify(
      {
        model,
        effort: "off",
        directory,
        reps,
        cases: selected.map((c) => c.id),
        results,
      },
      null,
      2,
    ),
  );

function parseToolArgs(raw: unknown): Record<string, any> {
  if (raw && typeof raw === "object") return raw as Record<string, any>;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function parseTranscript(file: string) {
  const lines = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const toolCalls: ToolCall[] = [];
  const texts: { at: string; text: string }[] = [];
  let firstUserTs: number | null = null;
  let firstAssistantTs: number | null = null;
  let lastAssistantTextTs: number | null = null;
  for (const entry of lines) {
    const msg = entry.message;
    if (!msg) continue;
    const at = entry.timestamp ? Date.parse(entry.timestamp) : null;
    if (msg.role === "user" && firstUserTs === null && at !== null) firstUserTs = at;
    if (msg.role === "assistant") {
      if (firstAssistantTs === null && at !== null) firstAssistantTs = at;
      for (const part of msg.content ?? []) {
        if (part.type === "toolCall" || part.type === "tool_use") {
          toolCalls.push({
            name: String(part.name ?? part.toolName ?? ""),
            args: parseToolArgs(part.arguments ?? part.input),
            ...(entry.timestamp ? { at: entry.timestamp } : {}),
          });
        }
        if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
          texts.push({ at: entry.timestamp ?? "", text: part.text });
          if (at !== null) lastAssistantTextTs = at;
        }
      }
    }
  }
  return {
    toolCalls,
    finalTranscriptText: texts.at(-1)?.text ?? "",
    firstActionMs:
      firstUserTs !== null && firstAssistantTs !== null ? firstAssistantTs - firstUserTs : null,
    modelTurnMs:
      firstUserTs !== null && lastAssistantTextTs !== null
        ? lastAssistantTextTs - firstUserTs
        : null,
  };
}

async function waitForTurn(dmId: string, assistantId: string, prompt: string) {
  const before = sqlite
    .prepare(
      "SELECT COUNT(*) AS c FROM message WHERE chat_id=? AND sender_kind='agent' AND sender_id=?",
    )
    .get(dmId, assistantId) as { c: number };
  const t0 = performance.now();
  sendMessage(dmId, { senderKind: "human", senderId: ctx.userId, body: prompt }, ctx);
  const tSent = performance.now();
  let firstRunningAt: number | null = null;
  let firstReplyAt: number | null = null;
  let run: any | null = null;
  let reply: string | null = null;
  let timedOut = false;
  const deadline = Date.now() + Number(process.env.ASSISTANT_BENCH_TURN_TIMEOUT_MS ?? 120_000);
  while (Date.now() < deadline) {
    const rows = sqlite
      .prepare(
        "SELECT * FROM agent_run WHERE chat_id=? AND side='chat' ORDER BY rowid DESC LIMIT 1",
      )
      .all(dmId) as any[];
    run = rows[0] ?? null;
    if (run?.status === "running" && firstRunningAt === null) firstRunningAt = performance.now();
    const replyRow = sqlite
      .prepare(
        "SELECT id, body FROM message WHERE chat_id=? AND sender_kind='agent' AND sender_id=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(dmId, assistantId) as { id: string; body: string } | undefined;
    const replyCount = sqlite
      .prepare(
        "SELECT COUNT(*) AS c FROM message WHERE chat_id=? AND sender_kind='agent' AND sender_id=?",
      )
      .get(dmId, assistantId) as { c: number };
    if (replyCount.c > before.c) {
      if (firstReplyAt === null) firstReplyAt = performance.now();
      reply = replyRow?.body ?? null;
    }
    if (run && ["completed", "failed", "aborted", "interrupted"].includes(run.status)) break;
    await new Promise((done) => setTimeout(done, 15));
  }
  const tDone = performance.now();
  if (!run || !["completed", "failed", "aborted", "interrupted"].includes(run?.status)) {
    timedOut = true;
    run =
      run ??
      sqlite
        .prepare(
          "SELECT * FROM agent_run WHERE chat_id=? AND side='chat' ORDER BY rowid DESC LIMIT 1",
        )
        .get(dmId);
  }
  if (reply === null && run?.assistant_message_id) {
    const row = sqlite
      .prepare("SELECT body FROM message WHERE id=?")
      .get(run.assistant_message_id) as { body: string } | undefined;
    reply = row?.body ?? null;
  }
  return {
    t0,
    sendMs: +(tSent - t0).toFixed(1),
    queueMs: firstRunningAt === null ? null : +(firstRunningAt - t0).toFixed(1),
    deliveryMs: firstReplyAt === null ? null : +(firstReplyAt - t0).toFixed(1),
    settledMs: +(tDone - t0).toFixed(1),
    timedOut,
    run,
    reply,
  };
}

function cleanupDm(dmId: string) {
  try {
    stopAssistantBrainTasksForChats([dmId], "chat_archived", new Date());
  } catch (error) {
    console.error("cleanup brain error", error);
  }
  sqlite
    .prepare(
      "UPDATE assistant_watch SET revoked_at=? WHERE assistant_chat_id=? AND revoked_at IS NULL",
    )
    .run(Date.now(), dmId);
  sqlite.prepare("UPDATE chat SET archived_at=unixepoch() WHERE id=?").run(dmId);
}

try {
  await startRuntime();
  sqlite
    .prepare(
      "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
    )
    .run(ctx.userId, HUMAN_NAME, "assistant-bench@example.test");
  const assistant = createAgentProfile(
    {
      name: "小助理",
      purpose: "assistant",
      model,
      effort: "off",
      persona: "你在项目里担任小助理。",
    },
    ctx,
  );

  // 先跑一轮不计分的预热，让提供商侧模型和运行时常驻变热。
  const warmFixture = seedFixture({
    assistantId: assistant.id,
    humanId: ctx.userId,
    label: "warmup",
  });
  const warmDm = createDirectChat(warmFixture.projectId, assistant.id, ctx).chat;
  const warm = await waitForTurn(warmDm.id, assistant.id, "你好，请用一句话介绍你自己。");
  console.log(
    "warmup",
    JSON.stringify({ status: warm.run?.status, deliveryMs: warm.deliveryMs, reply: warm.reply }),
  );
  cleanupDm(warmDm.id);

  for (let rep = 1; rep <= reps; rep += 1) {
    for (const caseDef of selected) {
      const fixture = seedFixture({
        assistantId: assistant.id,
        humanId: ctx.userId,
        label: `${caseDef.id}_r${rep}`,
      });
      const dm = createDirectChat(fixture.projectId, assistant.id, ctx).chat;
      if (caseDef.setupWatch) {
        applyAssistantWatch(
          {
            current: { id: dm.id, projectId: fixture.projectId },
            profile: { chatSideAssistant: true },
            userId: ctx.userId,
          } as any,
          { chatId: fixture.dms.builder, active: true, intervalSeconds: 3600 },
          new Date(),
        );
      }
      const measure = await waitForTurn(dm.id, assistant.id, caseDef.prompt);
      const run = measure.run;
      const snapshot = run?.config_snapshot ? JSON.parse(run.config_snapshot) : null;
      let transcript = {
        toolCalls: [] as ToolCall[],
        finalTranscriptText: "",
        firstActionMs: null as number | null,
        modelTurnMs: null as number | null,
      };
      if (snapshot?.sessionFile && existsSync(snapshot.sessionFile)) {
        try {
          transcript = parseTranscript(snapshot.sessionFile);
          writeFileSync(
            join(directory, `${caseDef.id}_r${rep}-transcript.jsonl`),
            readFileSync(snapshot.sessionFile),
          );
        } catch (error) {
          console.error("transcript parse error", error);
        }
      }
      const watchRows = sqlite
        .prepare(
          "SELECT target_chat_id AS targetChatId, interval_seconds AS intervalSeconds FROM assistant_watch WHERE assistant_chat_id=? AND revoked_at IS NULL",
        )
        .all(dm.id) as { targetChatId: string; intervalSeconds: number }[];
      let brainTasks: any[] = [];
      try {
        brainTasks = listAssistantBrainTasks(dm.id);
      } catch (error) {
        console.error("brain task read error", error);
      }
      const reply = measure.reply ?? "";
      writeFileSync(join(directory, `${caseDef.id}_r${rep}-reply.md`), reply);
      writeFileSync(
        join(directory, `${caseDef.id}_r${rep}-run.json`),
        JSON.stringify(
          {
            run: run
              ? {
                  id: run.id,
                  status: run.status,
                  error: run.error_message ?? null,
                  config: snapshot
                    ? {
                        model: snapshot.model,
                        thinking: snapshot.thinking,
                        side: snapshot.side,
                        sessionFile: snapshot.sessionFile,
                      }
                    : null,
                }
              : null,
            measure: {
              sendMs: measure.sendMs,
              queueMs: measure.queueMs,
              deliveryMs: measure.deliveryMs,
              settledMs: measure.settledMs,
              timedOut: measure.timedOut,
            },
            transcript: {
              firstActionMs: transcript.firstActionMs,
              modelTurnMs: transcript.modelTurnMs,
              toolCalls: transcript.toolCalls,
            },
            watchRows,
            brainTasks: brainTasks.map((t) => ({ status: t.status, brief: t.brief })),
          },
          null,
          2,
        ),
      );
      const evaluation = caseDef.evaluate({
        reply,
        calls: transcript.toolCalls,
        watchRows,
        brainTasks: brainTasks.map((t) => ({ status: t.status, brief: t.brief })),
        fixture,
      });
      const record = {
        case: caseDef.id,
        rep,
        status:
          run?.status === "completed" &&
          !measure.timedOut &&
          evaluation.decisionPass &&
          evaluation.factPass
            ? "PASS"
            : "FAIL",
        runStatus: run?.status ?? "missing",
        timedOut: measure.timedOut,
        model: snapshot?.model ?? null,
        effort: snapshot?.thinking ?? null,
        side: snapshot?.side ?? null,
        queueMs: measure.queueMs,
        deliveryMs: measure.deliveryMs,
        modelTurnMs: transcript.modelTurnMs,
        firstActionMs: transcript.firstActionMs,
        toolCalls: transcript.toolCalls.map((c) => ({ name: c.name, args: c.args })),
        decisionPass: evaluation.decisionPass,
        factPass: evaluation.factPass,
        decision: evaluation.decision,
        fact: evaluation.fact,
        reply,
        watchRows,
        brainTasks: brainTasks.map((t) => ({ status: t.status, brief: t.brief })),
      };
      results.push(record);
      writeResults();
      console.log(
        `${record.status} ${caseDef.id} r${rep} total=${record.deliveryMs ?? "?"}ms model=${record.modelTurnMs ?? "?"}ms first=${record.firstActionMs ?? "?"}ms tools=${record.toolCalls.map((c) => c.name).join("+") || "-"} decision=${evaluation.decisionPass} fact=${evaluation.factPass}`,
      );
      cleanupDm(dm.id);
    }
  }
  console.log("DONE", resultsFile);
} finally {
  await shutdownRuntime("assistant bench complete");
  await new Promise<void>((done) => server.close(() => done()));
}
