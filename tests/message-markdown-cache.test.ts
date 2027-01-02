import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

const parseCount = vi.hoisted(() => ({ value: 0 }));

vi.mock("react-markdown", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("react-markdown");
  return {
    ...actual,
    default: (options: Parameters<typeof actual.default>[0]) => {
      parseCount.value += 1;
      return actual.default(options);
    },
  };
});

import {
  MESSAGE_MARKDOWN_CACHE_MAX_ENTRIES,
  MessageMarkdown,
  messageMarkdownPropsEqual,
} from "../src/components/chat/message-markdown";
import { MessageList } from "../src/components/chat/message-list";
import type { Attachment } from "../src/contracts/attachment";
import type { MentionSpan, Message } from "../src/contracts/chat";
import type { MessageSkillSpan } from "../src/contracts/skill";

type MarkdownProps = {
  body: string;
  mentions: readonly MentionSpan[];
  skills: readonly MessageSkillSpan[];
  attachments?: readonly Attachment[];
  attachmentSpans?: readonly import("../src/contracts/chat").MessageAttachmentSpan[];
};

function renderMarkdown(props: MarkdownProps): string {
  return renderToStaticMarkup(createElement(MessageMarkdown, props));
}

function messageOf(props: MarkdownProps, id = "msg_cache_1"): Message {
  return {
    id,
    chatId: "cnv_cache_1",
    senderKind: "human",
    senderId: "usr_cache_1",
    body: props.body,
    mentions: [...props.mentions],
    skills: [...props.skills],
    attachments: [...(props.attachments ?? [])],
    attachmentSpans: [...(props.attachmentSpans ?? [])],
    createdAt: "2027-01-02T00:00:00.000Z",
  } as Message;
}

describe("消息正文解析缓存", () => {
  it("同值的新数组引用复用解析结果，父级重渲染不重算，正文或 span 变化才重新解析", () => {
    const body = "缓存一 **粗体** @Alpha";
    const mentionStart = body.indexOf("@Alpha");
    const mention: MentionSpan = {
      memberKind: "agent",
      memberId: "agp_alpha",
      start: mentionStart,
      end: body.length,
    };
    const props: MarkdownProps = { body, mentions: [mention], skills: [] };

    const base = parseCount.value;
    const first = renderMarkdown(props);
    expect(parseCount.value - base).toBe(1);
    expect(first).toContain('data-testid="message-mention"');
    expect(first).toContain('data-member-id="agp_alpha"');

    const sameValueProps: MarkdownProps = {
      ...props,
      mentions: props.mentions.map((span) => ({ ...span })),
      skills: [],
    };
    expect(messageMarkdownPropsEqual(props, sameValueProps)).toBe(true);
    const second = renderMarkdown(sameValueProps);
    expect(parseCount.value - base).toBe(1);
    expect(second).toBe(first);

    // 父级 MessageList 重新渲染（两条同消息实例）时，markdown 解析仍命中缓存。
    const message = messageOf(props);
    const list = (item: Message) =>
      renderToStaticMarkup(
        createElement(MessageList, {
          projectId: "prj_cache",
          messages: [item],
          profile: null,
          humanName: "Human",
        }),
      );
    const fromFirstParent = list(message);
    const fromSecondParent = list(message);
    expect(parseCount.value - base).toBe(1);
    expect(fromSecondParent).toBe(fromFirstParent);

    // 正文变化必须重新解析并重新渲染。
    const changedBody = `${body} 第二版`;
    const changedBodyHtml = renderMarkdown({ ...props, body: changedBody });
    expect(parseCount.value - base).toBe(2);
    expect(changedBodyHtml).not.toBe(first);
    expect(changedBodyHtml).toContain("第二版");

    // 正文不变但点名对象变化：新结果不能复用旧点名。
    const changedMention: MentionSpan = { ...mention, memberId: "agp_beta" };
    const nextProps: MarkdownProps = { body, mentions: [changedMention], skills: [] };
    expect(messageMarkdownPropsEqual(props, nextProps)).toBe(false);
    const changedMentionHtml = renderMarkdown(nextProps);
    expect(parseCount.value - base).toBe(3);
    expect(changedMentionHtml).toContain('data-member-id="agp_beta"');
    expect(changedMentionHtml).not.toContain('data-member-id="agp_alpha"');
  });

  it("技能与附件签名参与缓存键，同名正文下不同技能/附件不会串结果", () => {
    const skillBody = "📖alpha 做一件事";
    const skillSpan: MessageSkillSpan = { name: "alpha", start: 0, end: "📖alpha".length };
    const base = parseCount.value;
    const skillHtml = renderMarkdown({
      body: skillBody,
      mentions: [],
      skills: [skillSpan],
    });
    expect(parseCount.value - base).toBe(1);
    expect(skillHtml).toContain("alpha");

    const renamedSkillHtml = renderMarkdown({
      body: skillBody,
      mentions: [],
      skills: [{ ...skillSpan, name: "beta" }],
    });
    expect(parseCount.value - base).toBe(2);
    expect(renamedSkillHtml).toContain("beta");
    expect(renamedSkillHtml).not.toContain(">alpha<");

    const attachmentBody = "请看附件引用";
    const attachmentSpan = { attachmentId: "att_12345678", start: 3, end: 7 };
    const attachment: Attachment = {
      id: "att_12345678",
      filename: "first.txt",
      mimeType: "text/plain",
      byteSize: 12,
      createdAt: "2027-01-02T00:00:00.000Z",
    };
    const attachmentProps: MarkdownProps = {
      body: attachmentBody,
      mentions: [],
      skills: [],
      attachments: [attachment],
      attachmentSpans: [attachmentSpan],
    };
    const beforeAttachment = parseCount.value;
    const attachmentHtml = renderMarkdown(attachmentProps);
    expect(parseCount.value - beforeAttachment).toBe(1);
    expect(attachmentHtml).toContain('data-attachment-id="att_12345678"');
    expect(attachmentHtml).toContain("first.txt");

    const renamedAttachmentHtml = renderMarkdown({
      ...attachmentProps,
      attachments: [{ ...attachment, filename: "second.txt" }],
    });
    expect(parseCount.value - beforeAttachment).toBe(2);
    expect(renamedAttachmentHtml).toContain("second.txt");
    expect(renamedAttachmentHtml).not.toContain("first.txt");
  });

  it("缓存按条数上限淘汰最旧条目，长会话不会无限增长", () => {
    const base = parseCount.value;
    const bodies = Array.from(
      { length: MESSAGE_MARKDOWN_CACHE_MAX_ENTRIES + 2 },
      (_, index) => `缓存上限条目-${index}`,
    );
    const firstBody = bodies[0]!;
    renderMarkdown({ body: firstBody, mentions: [], skills: [] });
    expect(parseCount.value - base).toBe(1);
    for (const body of bodies.slice(1)) {
      renderMarkdown({ body, mentions: [], skills: [] });
    }
    expect(parseCount.value - base).toBe(bodies.length);

    // 第一条已是最旧条目被淘汰：再次渲染必须重新解析，证明缓存不会无限保留。
    renderMarkdown({ body: firstBody, mentions: [], skills: [] });
    expect(parseCount.value - base).toBe(bodies.length + 1);
  });
});
