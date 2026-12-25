import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import {
  HTML_MESSAGE_LIMIT,
  isCompleteHtmlDocument,
  sandboxDocument,
} from "../src/components/chat/html-block";
import { ARTIFACT_APPEARANCE_MESSAGE } from "../src/components/chat/html-artifact-theme";
import { MessageMarkdown } from "../src/components/chat/message-markdown";
import {
  REPLY_STREAM_LOOKUP_RETRY_MS,
  createReplyStreamRunLookup,
  replyStreamView,
  resolveReplyStreamTarget,
  type ReplyStreamLookupResponse,
} from "../src/components/chat/reply-stream-state";
import type {
  AgentRunStatus,
  ChatRunActivity,
  ChatRunState,
  ChatRunSummary,
  RunActivity,
} from "../src/contracts/agent-run";
import type { AgentProfile, AgentResult } from "../src/contracts/agent";
import type { Message } from "../src/contracts/chat";
import {
  conversationRunSide,
  sideRunState,
  sourceRunIdForMessage,
  workingRunsByOrigin,
} from "../src/components/chat/chat-run-display";
import { MessageList } from "../src/components/chat/message-list";
import { RunActivityGroup } from "../src/components/chat/run-activity";
import { isRunActive, RunStatusPanel, runStatusLabel } from "../src/components/chat/run-status";

function render(body: string) {
  return renderToStaticMarkup(createElement(MessageMarkdown, { body, mentions: [], skills: [] }));
}

const document =
  "<!doctype html><html><head><style>p{color:red}</style></head><body><p>hi</p></body></html>";

describe("消息里的 HTML", () => {
  it("白名单标签照常渲染，script 整块消失", () => {
    const html = render("<b>粗</b><script>alert(1)</script>");
    expect(html).toContain("<b>粗</b>");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("alert(1)");
  });

  it("事件属性被去掉", () => {
    const html = render('<p>文字<img src="x" onerror="alert(1)"></p>');
    expect(html).not.toContain("onerror");
  });

  it("javascript: 链接被去掉", () => {
    const html = render("[点我](javascript:alert(1))");
    expect(html).not.toContain("javascript:");
  });

  it("超长 HTML 走提示分支，不进渲染管线", () => {
    const html = render(`<p>${"a".repeat(HTML_MESSAGE_LIMIT)}</p>`);
    expect(html).toContain('data-testid="html-too-long"');
    expect(html).not.toContain("<p>aaa");
  });

  it("围栏里的完整文档进沙箱 iframe", () => {
    const html = render("```html\n" + document + "\n```");
    expect(html).toContain('data-testid="html-block"');
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain("allow-same-origin");
  });

  it("围栏里的片段补外壳后也进沙箱", () => {
    const html = render('```html\n<div style="border-radius:12px">片段</div>\n```');
    expect(html).toContain('data-testid="html-block"');
    expect(html).toContain("border-radius:12px");
  });

  it("围栏里没有标签就还是代码块", () => {
    const html = render("```html\n只是一个颜色名\n```");
    expect(html).not.toContain("html-block");
    expect(html).toContain("只是一个颜色名");
  });

  it("沙箱文档放行文档自己的脚本，但出不了网", () => {
    const wrapped = sandboxDocument(document);
    expect(wrapped).toContain('http-equiv="Content-Security-Policy"');
    expect(wrapped).toContain("script-src 'unsafe-inline'");
    expect(wrapped).toContain("default-src 'none'");
    expect(wrapped).toContain("style-src 'unsafe-inline'");
    expect(wrapped).not.toContain("nonce");
  });

  it("片段外壳给留白与正文字号，内容原样放进 body", () => {
    const wrapped = sandboxDocument("<div>片段</div>");
    expect(wrapped).toContain("padding:8px");
    expect(wrapped).toContain("font-size:14px");
    expect(wrapped).toContain("<body><div>片段</div></body>");
  });

  it("外观注入到文档，浅色是默认", () => {
    const wrapped = sandboxDocument("<div>片段</div>");
    expect(wrapped).toContain('<meta name="color-scheme" content="light">');
    expect(wrapped).toContain('paint("light")');
    expect(wrapped).toContain(ARTIFACT_APPEARANCE_MESSAGE);
  });

  it("深色文档给整份主题样式表，靠 .dark 覆盖 :root", () => {
    const wrapped = sandboxDocument("<div>片段</div>", "dark");
    expect(wrapped).toContain('<meta name="color-scheme" content="dark">');
    expect(wrapped).toContain('paint("dark")');
    expect(wrapped).toContain("--background");
    expect(wrapped).toContain("--muted-foreground");
    expect(wrapped).toContain(".dark {");
    expect(wrapped).not.toContain("background:Canvas");
  });

  it("完整文档自带 head 时主题样式插在它后面，不另起外壳", () => {
    const wrapped = sandboxDocument(document, "dark");
    expect(wrapped.match(/<head>/gu)).toHaveLength(1);
    expect(wrapped.indexOf('name="color-scheme"')).toBeGreaterThan(wrapped.indexOf("<head>"));
    expect(wrapped).toContain("<style>p{color:red}</style>");
  });

  it("完整文档判定不认普通片段", () => {
    expect(isCompleteHtmlDocument(document)).toBe(true);
    expect(isCompleteHtmlDocument("<div>片段</div>")).toBe(false);
  });
});

describe("回复流弹窗正文", () => {
  const base = { initialText: "打开时正文", streaming: true };

  it("最终消息优先，并且不再显示流式光标", () => {
    expect(
      replyStreamView({
        ...base,
        initialText: "打开时正文",
        liveText: "最新流式正文",
        rememberedText: "记得的正文",
        finalText: "最终消息正文",
      }),
    ).toEqual({ text: "最终消息正文", streaming: false });
  });

  it("终态先到时保留最近一次流式正文，不回退到打开时的旧文本", () => {
    expect(
      replyStreamView({
        ...base,
        liveText: undefined,
        rememberedText: "终态前最后看到的正文",
        finalText: undefined,
        streaming: false,
      }),
    ).toEqual({ text: "终态前最后看到的正文", streaming: false });
  });

  it("最终消息延迟到达时继续显示已见正文，到达后换成完整最终消息", () => {
    const delayed = replyStreamView({
      ...base,
      liveText: undefined,
      rememberedText: "终态前最后看到的正文",
      finalText: undefined,
      streaming: false,
    });
    expect(delayed.text).toBe("终态前最后看到的正文");
    expect(
      replyStreamView({ ...base, rememberedText: delayed.text, finalText: "完整最终消息" }).text,
    ).toBe("完整最终消息");
  });

  it("活动快照更新时显示最新流式正文并保留光标", () => {
    expect(
      replyStreamView({
        ...base,
        liveText: "新到的流式正文",
        rememberedText: "早先的正文",
      }),
    ).toEqual({ text: "新到的流式正文", streaming: true });
  });

  it("尚无任何新正文时回退到打开弹窗时的正文", () => {
    expect(replyStreamView({ ...base, streaming: false })).toEqual({
      text: "打开时正文",
      streaming: false,
    });
  });
});

describe("回复流最终消息查询调度", () => {
  async function flush() {
    await Promise.resolve();
    await Promise.resolve();
  }

  function fakeClock() {
    let time = 0;
    let nextHandle = 1;
    const tasks = new Map<number, { at: number; run: () => void }>();
    return {
      now: () => time,
      schedule: (task: () => void, delayMs: number) => {
        const handle = nextHandle++;
        tasks.set(handle, { at: time + delayMs, run: task });
        return handle;
      },
      cancel: (handle: unknown) => {
        tasks.delete(handle as number);
      },
      advance(ms: number) {
        time += ms;
        for (const [handle, entry] of Array.from(tasks)) {
          if (entry.at > time) continue;
          tasks.delete(handle);
          entry.run();
        }
      },
      pending: () => tasks.size,
    };
  }

  it("连续 4 次查询失败后不缓存空值，冷却后的轮询仍能拿到最终消息", async () => {
    let response: ReplyStreamLookupResponse = { ok: false };
    let calls = 0;
    const resolved: string[] = [];
    const clock = fakeClock();
    const lookup = createReplyStreamRunLookup({
      load: async () => {
        calls += 1;
        return response;
      },
      onResolved: (messageId) => resolved.push(messageId),
      now: clock.now,
      schedule: clock.schedule,
      cancel: clock.cancel,
    });
    lookup.start();
    await flush();
    for (let i = 0; i < 3; i++) {
      clock.advance(REPLY_STREAM_LOOKUP_RETRY_MS);
      await flush();
    }
    expect(calls).toBe(4);
    expect(clock.pending()).toBe(0);
    expect(resolved).toEqual([]);

    clock.advance(REPLY_STREAM_LOOKUP_RETRY_MS);
    response = { ok: true, status: "completed", assistantMessageId: "msg_a" };
    lookup.poll();
    await flush();
    expect(calls).toBe(5);
    expect(resolved).toEqual(["msg_a"]);
  });

  it("连续 queued/running 后不缓存空值，确认终态且没有消息才缓存空串", async () => {
    let response: ReplyStreamLookupResponse = { ok: true, status: "queued" };
    const resolved: string[] = [];
    const clock = fakeClock();
    const lookup = createReplyStreamRunLookup({
      load: async () => response,
      onResolved: (messageId) => resolved.push(messageId),
      now: clock.now,
      schedule: clock.schedule,
      cancel: clock.cancel,
    });
    lookup.start();
    await flush();
    for (let i = 0; i < 3; i++) {
      clock.advance(REPLY_STREAM_LOOKUP_RETRY_MS);
      await flush();
    }
    expect(clock.pending()).toBe(0);
    expect(resolved).toEqual([]);

    clock.advance(REPLY_STREAM_LOOKUP_RETRY_MS);
    response = { ok: true, status: "running" };
    lookup.poll();
    await flush();
    expect(resolved).toEqual([]);

    clock.advance(REPLY_STREAM_LOOKUP_RETRY_MS);
    response = { ok: true, status: "completed" };
    lookup.poll();
    await flush();
    expect(resolved).toEqual([""]);
  });

  it("冷却期内不重复查询，dispose 后忽略在途结果", async () => {
    const resolved: string[] = [];
    const clock = fakeClock();
    let calls = 0;
    let resolveLoad: (result: ReplyStreamLookupResponse) => void = () => {};
    const lookup = createReplyStreamRunLookup({
      load: () => {
        calls += 1;
        return new Promise<ReplyStreamLookupResponse>((resolve) => {
          resolveLoad = resolve;
        });
      },
      onResolved: (messageId) => resolved.push(messageId),
      now: clock.now,
      schedule: clock.schedule,
      cancel: clock.cancel,
    });
    lookup.start();
    lookup.poll();
    expect(calls).toBe(1);
    resolveLoad({ ok: true, status: "completed", assistantMessageId: "msg_a" });
    await flush();
    expect(resolved).toEqual(["msg_a"]);

    let resolveDisposed: (result: ReplyStreamLookupResponse) => void = () => {};
    const disposed = createReplyStreamRunLookup({
      load: () =>
        new Promise<ReplyStreamLookupResponse>((resolve) => {
          resolveDisposed = resolve;
        }),
      onResolved: (messageId) => resolved.push(messageId),
      now: clock.now,
      schedule: clock.schedule,
      cancel: clock.cancel,
    });
    disposed.start();
    disposed.dispose();
    resolveDisposed({ ok: true, status: "completed", assistantMessageId: "msg_b" });
    await flush();
    expect(resolved).toEqual(["msg_a"]);
  });

  it("冷却未满时 poll 不重复查询，满 900ms 后才再查", async () => {
    const resolved: string[] = [];
    const clock = fakeClock();
    let calls = 0;
    let response: ReplyStreamLookupResponse = { ok: false };
    const lookup = createReplyStreamRunLookup({
      load: async () => {
        calls += 1;
        return response;
      },
      onResolved: (messageId) => resolved.push(messageId),
      now: clock.now,
      schedule: clock.schedule,
      cancel: clock.cancel,
    });
    lookup.start();
    await flush();
    clock.advance(REPLY_STREAM_LOOKUP_RETRY_MS - 1);
    lookup.poll();
    await flush();
    expect(calls).toBe(1);
    expect(resolved).toEqual([]);

    response = { ok: true, status: "completed", assistantMessageId: "msg_a" };
    clock.advance(1);
    lookup.poll();
    await flush();
    expect(calls).toBe(2);
    expect(resolved).toEqual(["msg_a"]);
  });
});

describe("回复流弹窗最终消息定位", () => {
  const messages = [
    { id: "msg_a", body: "A 的最终回复" },
    { id: "msg_b", body: "B 的最终回复" },
  ];

  it("群聊并发 run：latest 指向别的 run 时不借用它的消息，改为按 runId 查询", () => {
    expect(
      resolveReplyStreamTarget({
        runId: "run_a",
        hasActiveRow: false,
        latestRun: { id: "run_b", assistantMessageId: "msg_b" },
        messages,
      }),
    ).toEqual({ needsRunLookup: true });
  });

  it("按 runId 查询到最终消息后取对应正文，且不再重复查询", () => {
    expect(
      resolveReplyStreamTarget({
        runId: "run_a",
        hasActiveRow: false,
        latestRun: { id: "run_b", assistantMessageId: "msg_b" },
        lookedUpMessageId: "msg_a",
        messages,
      }),
    ).toEqual({ assistantMessageId: "msg_a", finalText: "A 的最终回复", needsRunLookup: false });
  });

  it("终态先到、最终消息尚未出现在列表里时继续按 runId 定位，不回退", () => {
    expect(
      resolveReplyStreamTarget({
        runId: "run_a",
        hasActiveRow: false,
        latestRun: { id: "run_a", assistantMessageId: "msg_a" },
        messages: [],
      }),
    ).toEqual({ assistantMessageId: "msg_a", needsRunLookup: false });
  });

  it("已结束 run 的工具记录带出产出消息时直接取正文，不需要查询", () => {
    expect(
      resolveReplyStreamTarget({
        runId: "run_a",
        hasActiveRow: false,
        settledAssistantMessageId: "msg_a",
        latestRun: { id: "run_b", assistantMessageId: "msg_b" },
        messages,
      }),
    ).toEqual({ assistantMessageId: "msg_a", finalText: "A 的最终回复", needsRunLookup: false });
  });

  it("run 仍在活动列表里时不查询，也不把其他 run 的消息当成最终正文", () => {
    expect(
      resolveReplyStreamTarget({
        runId: "run_a",
        hasActiveRow: true,
        latestRun: { id: "run_b", assistantMessageId: "msg_b" },
        messages,
      }),
    ).toEqual({ needsRunLookup: false });
  });
});

describe("小助理 DM 工作侧 run 展示", () => {
  const at = "2026-12-25T01:00:00.000Z";

  function step(id: string, detail: string) {
    return {
      id,
      kind: "bash" as const,
      label: "Bash 命令",
      detail,
      toolName: "bash",
      startedAt: at,
      status: "done" as const,
      durationMs: 10,
    };
  }

  function activity(entries: ReturnType<typeof step>[], reply?: string): RunActivity {
    return {
      current: null,
      entries,
      updatedAt: at,
      ...(reply ? { responseStream: { text: reply, updatedAt: at } } : {}),
    };
  }

  function summary(
    id: string,
    side: "chat" | "working",
    status: AgentRunStatus = "completed",
    extra: Partial<ChatRunSummary> = {},
  ): ChatRunSummary {
    return {
      id,
      side,
      instanceId: "ins_demo",
      chatId: "chat_demo",
      projectId: "prj_demo",
      requestId: `req_${id}`,
      status,
      queuedAt: at,
      sessionId: "ses_demo",
      ...extra,
    };
  }

  function runState(): ChatRunState {
    const chatLatest = summary("run_chat", "chat");
    const workingActive = summary("run_work_active", "working", "running", {
      queuedAt: "2026-12-25T01:00:02.000Z",
      originRunId: "run_chat",
    });
    const workingLatest = summary("run_work_done", "working", "completed", {
      queuedAt: "2026-12-25T01:00:01.000Z",
      originRunId: "run_chat",
    });
    return {
      enabled: true,
      latest: chatLatest,
      active: [],
      inputs: [],
      sides: {
        chat: { latest: chatLatest, active: [], inputs: [] },
        working: {
          latest: workingLatest,
          active: [
            {
              id: workingActive.id,
              side: "working",
              instanceId: workingActive.instanceId,
              status: "running",
              originRunId: "run_chat",
              queuedAt: workingActive.queuedAt,
              activity: activity([step("call_active", "pnpm test")], "正在跑测试\n最后一行"),
            },
          ],
          inputs: [],
        },
      },
    };
  }

  function message(id: string, senderId = "prof_demo"): Message {
    return {
      id,
      chatId: "chat_demo",
      senderKind: "agent",
      senderId,
      body: "来源回复正文",
      createdAt: at,
      skills: [],
      mentions: [],
      attachments: [],
      attachmentSpans: [],
    };
  }

  it("按侧读取 latest/active/inputs，工作侧活动不会伪装成对话侧活动", () => {
    const state = runState();
    expect(sideRunState(state, "chat").active).toEqual([]);
    expect(sideRunState(state, "working").active.map((row) => row.id)).toEqual(["run_work_active"]);
    expect(runStatusLabel(state, "chat")).toBe("已完成");
    expect(runStatusLabel(state, "working")).toBe("已完成");
    expect(isRunActive(state, "chat")).toBe(false);
    expect(isRunActive(state, "working")).toBe(true);
    // 未指定侧时保留单侧读取者的顶层面。
    expect(isRunActive(state)).toBe(false);
    expect(runStatusLabel(state)).toBe("已完成");
  });

  function profileResult(chatSideEnabled: boolean): AgentResult<AgentProfile> {
    return {
      ok: true,
      requestId: "req_profile",
      data: {
        id: "agt_demo",
        name: "小助理",
        purpose: "assistant",
        persona: "",
        harness: "pi",
        chatSideEnabled,
        chatSideAssistant: chatSideEnabled,
        createdBy: "usr_demo",
        createdAt: at,
        updatedAt: at,
      },
    };
  }

  it("只有启用 chatSide 的小助理 DM 对话侧是 chat；其他 Chat 都是 working", () => {
    const assistant = profileResult(true);
    const worker = profileResult(false);
    expect(conversationRunSide(assistant, "dm")).toBe("chat");
    expect(conversationRunSide(worker, "dm")).toBe("working");
    expect(conversationRunSide(assistant, "thread")).toBe("working");
    expect(conversationRunSide(assistant, "crew")).toBe("working");
    expect(conversationRunSide(null, "dm")).toBe("working");
  });

  it("工作侧历史与活动按来源 runId 分组，同 runId 不重复挂载", () => {
    const state = runState();
    const settled: ChatRunActivity[] = [
      {
        runId: "run_work_done",
        side: "working",
        instanceId: "ins_demo",
        originRunId: "run_chat",
        queuedAt: "2026-12-25T01:00:01.000Z",
        status: "completed",
        activity: activity([step("call_done", "git status")], "工作一\n最后一行"),
      },
      {
        runId: "run_work_active",
        side: "working",
        instanceId: "ins_demo",
        originRunId: "run_chat",
        queuedAt: "2026-12-25T01:00:02.000Z",
        status: "completed",
        activity: activity([step("call_stale", "旧快照")], "旧快照"),
      },
      {
        runId: "run_chat",
        side: "chat",
        instanceId: "ins_demo",
        assistantMessageId: "msg_source",
        status: "completed",
        activity: activity([step("call_chat", "对话侧工具")]),
      },
    ];
    const grouped = workingRunsByOrigin(state, settled);
    expect([...grouped.keys()]).toEqual(["run_chat"]);
    const runs = grouped.get("run_chat")!;
    expect(runs.map((run) => run.runId)).toEqual(["run_work_done", "run_work_active"]);
    expect(runs.find((run) => run.runId === "run_work_active")?.status).toBe("running");
    expect(runs.find((run) => run.runId === "run_work_active")?.activity.entries[0]?.detail).toBe(
      "pnpm test",
    );
    expect(
      runs.find((run) => run.runId === "run_work_done")?.activity.responseStream?.text,
    ).toContain("最后一行");
  });

  it("来源消息按 chat-side 记录 runId 或 InfoHub 关联定位来源 run", () => {
    const record = { runId: "run_chat" } as ChatRunActivity;
    expect(sourceRunIdForMessage(record, [{ runId: "run_other" }])).toBe("run_chat");
    expect(sourceRunIdForMessage(undefined, [{ runId: "run_links" }])).toBe("run_links");
    expect(sourceRunIdForMessage(undefined, undefined)).toBeUndefined();
  });

  it("小助理 DM 的来源回复底部按 runId 分别挂载工作 run，对话侧与工作侧互不包裹", () => {
    const state = runState();
    const sourceMessage = message("msg_source");
    const chatRecord: ChatRunActivity = {
      runId: "run_chat",
      side: "chat",
      instanceId: "ins_demo",
      assistantMessageId: sourceMessage.id,
      status: "completed",
      activity: activity([step("call_chat", "sprout_delegate")]),
    };
    const workRecord: ChatRunActivity = {
      runId: "run_work_done",
      side: "working",
      instanceId: "ins_demo",
      originRunId: "run_chat",
      queuedAt: "2026-12-25T01:00:01.000Z",
      status: "completed",
      activity: activity(
        [step("call_work", "pnpm verify")],
        "工作侧第一行\n工作侧中间\n工作侧最后一行",
      ),
    };
    const workingRuns = workingRunsByOrigin(state, [chatRecord, workRecord]);
    const html = renderToStaticMarkup(
      createElement(MessageList, {
        projectId: "prj_demo",
        messages: [sourceMessage],
        profile: null,
        humanName: "Human",
        runActivityByMessage: new Map([[sourceMessage.id, chatRecord]]),
        workingRunsByOrigin: workingRuns,
        onOpenReplyStream: () => {},
      }),
    );
    expect(html.match(/data-testid="message-run-activity"/g)).toHaveLength(1);
    expect(html.match(/data-testid="working-run"/g)).toHaveLength(2);
    expect(html).toContain('data-run-id="run_work_done"');
    expect(html).toContain('data-run-id="run_work_active"');
    expect(html).toContain('data-origin-run-id="run_chat"');
    // 工作 run 独立回复流：完整文本与工具记录都在自己的组里。
    expect(html).toContain("工作侧第一行");
    expect(html).toContain("工作侧最后一行");
    expect(html).toContain("pnpm verify");
    expect(html).toContain("pnpm test");
    // 收起态显示回复末行。
    expect(html).toContain("工作侧最后一行");
    // 工作侧组不与对话侧组互相嵌套：message-run-activity 在 working-run 之前闭合。
    const chatStart = html.indexOf('data-testid="message-run-activity"');
    const workStart = html.indexOf('data-testid="working-run"');
    expect(chatStart).toBeGreaterThan(-1);
    expect(workStart).toBeGreaterThan(chatStart);
    const between = html.slice(chatStart, workStart);
    expect(between.match(/<\/details>/g)).toHaveLength(1);
    expect(between.match(/<details/g)).toHaveLength(1);
  });

  it("工作 run 的展开回复流从顶部阅读，保留全文弹窗入口", () => {
    const markup = renderToStaticMarkup(
      createElement(RunActivityGroup, {
        activity: activity(
          [step("call_work", "pnpm verify")],
          "第一行\n第二行\n第三行\n第四行\n第五行\n第六行",
        ),
        status: "completed",
        runId: "run_work",
        side: "working",
        replyFromTop: true,
        onOpenReplyStream: () => {},
      }),
    );
    expect(markup).toContain('data-run-id="run_work"');
    expect(markup).toContain('data-run-side="working"');
    expect(markup).toContain('data-reply-align="start"');
    expect(markup).toContain('data-testid="reply-stream"');
  });

  it("已结束工作 run 的独立回复流直接作为全文，不需要再查最终消息", () => {
    expect(
      resolveReplyStreamTarget({
        runId: "run_work",
        hasActiveRow: false,
        hasSettledRecord: true,
        settledReplyText: "工作侧完整回复",
        latestRun: summary("run_chat", "chat", "completed", { assistantMessageId: "msg_chat" }),
        messages: [{ id: "msg_chat", body: "来源回复正文" }],
      }),
    ).toEqual({ finalText: "工作侧完整回复", needsRunLookup: false });
  });

  it("来源回复尚未落库时，状态面板按来源 runId 挂在活动 chat-side 下", () => {
    const base = runState();
    const chatActive = summary("run_chat", "chat", "running");
    const state: ChatRunState = {
      ...base,
      latest: chatActive,
      sides: {
        ...base.sides!,
        chat: {
          latest: chatActive,
          active: [
            {
              id: chatActive.id,
              side: "chat",
              instanceId: chatActive.instanceId,
              status: "running",
              queuedAt: chatActive.queuedAt,
              activity: activity([step("call_chat_live", "sprout_dispatch")], "正在交办"),
            },
          ],
          inputs: [],
        },
      },
    };
    const settledWork: ChatRunActivity[] = [
      {
        runId: "run_work_done",
        side: "working",
        instanceId: "ins_demo",
        originRunId: "run_chat",
        queuedAt: "2026-12-25T01:00:01.000Z",
        status: "completed",
        activity: activity([step("call_done", "git status")], "工作回复"),
      },
    ];
    const markup = renderToStaticMarkup(
      createElement(RunStatusPanel, {
        state,
        messages: [],
        chatKind: "dm",
        side: "chat",
        workingRunsByOrigin: workingRunsByOrigin(state, settledWork),
        onOpenReplyStream: () => {},
      }),
    );
    expect(markup).toContain('data-testid="working-run"');
    expect(markup).toContain('data-run-id="run_work_done"');
    expect(markup).toContain('data-origin-run-id="run_chat"');
    expect(markup).toContain('data-run-side="chat"');
    expect(markup).toContain('data-run-side="working"');
  });
});
