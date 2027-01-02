import {
  cloneElement,
  createElement,
  Fragment,
  isValidElement,
  memo,
  type ElementType,
  type ReactElement,
  type ReactNode,
} from "react";
import { AtSign, BookOpen } from "lucide-react";
import Markdown, { type Components, type Options } from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import type { Attachment } from "../../contracts/attachment";
import type { MentionSpan, MessageAttachmentSpan } from "../../contracts/chat";
import type { MessageSkillSpan } from "../../contracts/skill";
import {
  AttachmentMissingRef,
  AttachmentRefChip,
  MessageAttachments,
  partitionAttachments,
} from "./message-attachments";
import { maskMessageSegments, type MessageSegment, type MessageSentinel } from "./message-segments";
import { containsHtml, exceedsHtmlLimit, HTML_MESSAGE_LIMIT, HtmlBlock } from "./html-block";
import { Icon } from "../ui/icon";
import "./markdown-content.css";

/**
 * 消息正文的 markdown 渲染。
 *
 * 允许的构造：加粗、斜体、行内代码、围栏代码、无序与有序列表、标题、引用块、链接（含 remark-gfm
 * 认出的裸 URL），以及 gfm 顺带带来的表格与删除线。原文里的 HTML 先经 rehype-raw 解析，再过
 * rehype-sanitize 的白名单，脚本、事件属性与 `javascript:` 链接都落不下来；围栏标为 html 的完整文档
 * 进 `HtmlBlock` 的沙箱 iframe。不含 HTML 的消息不挂这两个插件，保持原来的解析路径。
 *
 * 单条消息的 HTML 超过 `HTML_MESSAGE_LIMIT` 时整条退回原文，见 `exceedsHtmlLimit`。
 *
 * 两处刻意的降级：
 * - markdown 源里的图片不渲染。正文可以来自模型与外部输入，渲染它等于让任何一条消息都能让读者的浏览器
 *   去请求任意外部地址，react-markdown 还会顺带带出一条 preload link。附件图片不走这条路：它有自己的
 *   鉴权读取路由（`/api/attachments/<id>`），字节只在同一个 Project 的会话里可取。
 * - 站外链接补 rel 并另开标签页，不把应用页导航走。
 *
 * 点名、技能与附件引用的冻结区间先占位成带 nonce 的哨兵，解析后再回填成既有组件，字符范围一字不改。
 *
 * 解析结果按「正文 + 冻结 span/附件签名」缓存：同一份输入连同它的哨兵 nonce 与附件映射一起复用，
 * 任一输入变化都会生成新键重新解析，不会把不同消息的点名、技能或附件串在一起。缓存有条数与
 * 权重上限，长会话里只保留最近用到的正文。
 */
type MessageMarkdownProps = {
  body: string;
  mentions: readonly MentionSpan[];
  skills: readonly MessageSkillSpan[];
  attachments?: readonly Attachment[];
  attachmentSpans?: readonly MessageAttachmentSpan[];
};

const EMPTY_ATTACHMENTS: readonly Attachment[] = [];
const EMPTY_ATTACHMENT_SPANS: readonly MessageAttachmentSpan[] = [];
const EMPTY_REHYPE_PLUGINS: NonNullable<Options["rehypePlugins"]> = [];
const REMARK_PLUGINS: NonNullable<Options["remarkPlugins"]> = [remarkGfm];

/** 缓存条数上限：够覆盖当前窗口的常用消息，又不会随长会话无限增长。 */
export const MESSAGE_MARKDOWN_CACHE_MAX_ENTRIES = 64;
/** 缓存权重上限（按缓存键与正文长度估算），挡住超长消息挤占内存。 */
export const MESSAGE_MARKDOWN_CACHE_MAX_WEIGHT = 4 * 1024 * 1024;

type CachedMarkdown = {
  content: ReactElement;
  figures: Attachment[];
  chips: Attachment[];
  weight: number;
};

const markdownCache = new Map<string, CachedMarkdown>();

export const MessageMarkdown = memo(function MessageMarkdown(props: MessageMarkdownProps) {
  // 退回到原文的这条路在 hooks 之前分岔：超长正文不值得再跑一遍切片与哨兵回填。
  if (exceedsHtmlLimit(props.body)) return <OversizeHtml body={props.body} />;
  return <MessageMarkdownBody {...props} />;
}, messageMarkdownPropsEqual);

function OversizeHtml({ body }: { body: string }) {
  return (
    <div className="message-markdown markdown-content">
      <p data-testid="html-too-long" className="text-muted-foreground">
        {`这条消息的 HTML 超过 ${HTML_MESSAGE_LIMIT.toLocaleString("en-US")} 字符，按原文显示。`}
      </p>
      <pre>{body}</pre>
    </div>
  );
}

function MessageMarkdownBody(props: MessageMarkdownProps) {
  const { body, mentions, skills } = props;
  const attachments = props.attachments ?? EMPTY_ATTACHMENTS;
  const attachmentSpans = props.attachmentSpans ?? EMPTY_ATTACHMENT_SPANS;
  const { content, figures, chips } = cachedMarkdown(
    body,
    mentions,
    skills,
    attachments,
    attachmentSpans,
  );
  return (
    <div className="message-markdown markdown-content">
      {content}
      <MessageAttachments figures={figures} chips={chips} />
    </div>
  );
}

function sameMentionSpans(left: readonly MentionSpan[], right: readonly MentionSpan[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (
      a === b ||
      (a.memberKind === b.memberKind &&
        a.memberId === b.memberId &&
        a.start === b.start &&
        a.end === b.end)
    )
      continue;
    return false;
  }
  return true;
}

function sameSkillSpans(left: readonly MessageSkillSpan[], right: readonly MessageSkillSpan[]) {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a === b || (a.name === b.name && a.start === b.start && a.end === b.end)) continue;
    return false;
  }
  return true;
}

function sameAttachmentSpans(
  left: readonly MessageAttachmentSpan[],
  right: readonly MessageAttachmentSpan[],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a === b || (a.attachmentId === b.attachmentId && a.start === b.start && a.end === b.end))
      continue;
    return false;
  }
  return true;
}

function sameAttachments(left: readonly Attachment[], right: readonly Attachment[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (
      a === b ||
      (a.id === b.id &&
        a.filename === b.filename &&
        a.mimeType === b.mimeType &&
        a.byteSize === b.byteSize &&
        a.createdAt === b.createdAt)
    )
      continue;
    return false;
  }
  return true;
}

/** 上层可能每次渲染都传新数组引用；按值比较后仍复用同一份渲染结果。 */
export function messageMarkdownPropsEqual(
  previous: MessageMarkdownProps,
  next: MessageMarkdownProps,
): boolean {
  if (previous === next) return true;
  return (
    previous.body === next.body &&
    sameMentionSpans(previous.mentions, next.mentions) &&
    sameSkillSpans(previous.skills, next.skills) &&
    sameAttachmentSpans(
      previous.attachmentSpans ?? EMPTY_ATTACHMENT_SPANS,
      next.attachmentSpans ?? EMPTY_ATTACHMENT_SPANS,
    ) &&
    sameAttachments(
      previous.attachments ?? EMPTY_ATTACHMENTS,
      next.attachments ?? EMPTY_ATTACHMENTS,
    )
  );
}

function markdownCacheKey(
  body: string,
  mentions: readonly MentionSpan[],
  skills: readonly MessageSkillSpan[],
  attachmentSpans: readonly MessageAttachmentSpan[],
  attachments: readonly Attachment[],
): string {
  return JSON.stringify([
    body,
    mentions.map((span) => [span.memberKind, span.memberId, span.start, span.end]),
    skills.map((span) => [span.name, span.start, span.end]),
    attachmentSpans.map((span) => [span.attachmentId, span.start, span.end]),
    attachments.map((attachment) => [
      attachment.id,
      attachment.filename,
      attachment.mimeType,
      attachment.byteSize,
      attachment.createdAt,
    ]),
  ]);
}

function cachedMarkdown(
  body: string,
  mentions: readonly MentionSpan[],
  skills: readonly MessageSkillSpan[],
  attachments: readonly Attachment[],
  attachmentSpans: readonly MessageAttachmentSpan[],
): CachedMarkdown {
  const key = markdownCacheKey(body, mentions, skills, attachmentSpans, attachments);
  const cached = markdownCache.get(key);
  if (cached !== undefined) {
    // Map 的插入顺序就是 LRU 顺序：命中后移到末尾。
    markdownCache.delete(key);
    markdownCache.set(key, cached);
    return cached;
  }

  const { text, sentinels } = maskMessageSegments(body, mentions, skills, attachmentSpans);
  const attachmentsById = new Map(attachments.map((attachment) => [attachment.id, attachment]));
  const components = componentsWithSentinels(sentinels, attachmentsById);
  const hasHtml = containsHtml(body);
  const rehypePlugins: NonNullable<Options["rehypePlugins"]> = hasHtml
    ? [rehypeRaw, [rehypeSanitize]]
    : EMPTY_REHYPE_PLUGINS;
  // react-markdown 的 Markdown 是同步纯函数组件（无 hooks），直接调用就能把解析树缓存成 React
  // 元素，再在同一位置渲染时 React 会跳过整棵子树，换实例/重挂也能直接复用解析结果。
  const content = Markdown({
    children: text,
    remarkPlugins: REMARK_PLUGINS,
    rehypePlugins,
    components,
  });
  const { figures, chips } = partitionAttachments(attachments, attachmentSpans);
  const entry: CachedMarkdown = {
    content,
    figures,
    chips,
    weight: key.length + text.length,
  };
  if (entry.weight <= MESSAGE_MARKDOWN_CACHE_MAX_WEIGHT) {
    markdownCache.set(key, entry);
    let totalWeight = 0;
    for (const value of markdownCache.values()) totalWeight += value.weight;
    while (
      markdownCache.size > MESSAGE_MARKDOWN_CACHE_MAX_ENTRIES ||
      totalWeight > MESSAGE_MARKDOWN_CACHE_MAX_WEIGHT
    ) {
      const oldestKey = markdownCache.keys().next().value;
      if (oldestKey === undefined) break;
      totalWeight -= markdownCache.get(oldestKey)?.weight ?? 0;
      markdownCache.delete(oldestKey);
    }
  }
  return entry;
}

/** 可能装正文的标签：统一走同一个回填函数，叶子里的哨兵就地换成点名或技能 pill。 */
const TEXT_TAGS = [
  "p",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "strong",
  "em",
  "code",
  "td",
  "th",
] as const;

type SentinelProps = { children?: ReactNode; node?: unknown } & Record<string, unknown>;

function componentsWithSentinels(
  sentinels: readonly MessageSentinel[],
  attachmentsById: ReadonlyMap<string, Attachment>,
): Components {
  const fill = (children: ReactNode): ReactNode =>
    fillSentinels(children, sentinels, attachmentsById);
  const components: Record<string, (props: SentinelProps) => ReactNode> = {};
  for (const tag of TEXT_TAGS) {
    // react-markdown 会额外传 node；它不是 DOM 属性，不能落到元素上。
    components[tag] = ({ children, node: _node, ...rest }) =>
      createElement(tag as ElementType, rest, fill(children));
  }
  components.a = ({ children, node: _node, href, ...rest }) =>
    createElement("a", { ...rest, href, ...externalLinkAttributes(href) }, fill(children));
  components.img = ({ node: _node, src, alt }) => createElement("span", null, imageText(src, alt));
  components.pre = ({ children, node: _node, ...rest }) => {
    const source = fencedHtmlSource(children);
    return source === null
      ? createElement("pre", rest, children)
      : createElement(HtmlBlock, { source });
  };
  return components as unknown as Components;
}

/** 围栏标为 html 就换 sandbox 面：片段由 `sandboxDocument` 补外壳，`<style>` 与 `style=` 才生效。 */
function fencedHtmlSource(children: ReactNode): string | null {
  if (!isValidElement<{ className?: string; children?: ReactNode }>(children)) return null;
  const { className, children: source } = children.props;
  if (!/language-html\b/u.test(className ?? "")) return null;
  return typeof source === "string" && containsHtml(source) ? source : null;
}

/** 站外链接不继承应用页的 referrer，也不把用户从 Chat 里导航走。 */
function externalLinkAttributes(href: unknown): { rel?: string; target?: string } {
  return typeof href === "string" && /^https?:/iu.test(href)
    ? { rel: "noreferrer", target: "_blank" }
    : {};
}

/** RM1 的图片降级：只留可读文字，绝不发出请求；字节与鉴权在 RM2。 */
function imageText(src: unknown, alt: unknown): string {
  if (typeof alt === "string" && alt.length > 0) return alt;
  return typeof src === "string" ? src : "";
}

function fillSentinels(
  node: ReactNode,
  sentinels: readonly MessageSentinel[],
  attachmentsById: ReadonlyMap<string, Attachment>,
): ReactNode {
  if (typeof node === "string") return splitSentinels(node, sentinels, attachmentsById);
  if (Array.isArray(node)) {
    return node.map((child, index) => (
      <Fragment key={index}>
        {fillSentinels(child as ReactNode, sentinels, attachmentsById)}
      </Fragment>
    ));
  }
  if (isValidElement<{ children?: ReactNode }>(node) && node.props.children !== undefined) {
    return cloneElement(node, {
      children: fillSentinels(node.props.children, sentinels, attachmentsById),
    });
  }
  return node;
}

/**
 * 按每个哨兵的完整 token 切分，不做共享正则匹配：token 带一次性 nonce，正文自身不可能与它同形。
 * 某个 token 在该文本里没出现时原样留下，绝不吞字。
 */
function splitSentinels(
  text: string,
  sentinels: readonly MessageSentinel[],
  attachmentsById: ReadonlyMap<string, Attachment>,
): ReactNode {
  let parts: ReactNode[] = [text];
  let key = 0;
  for (const sentinel of sentinels) {
    const next: ReactNode[] = [];
    for (const part of parts) {
      if (typeof part !== "string") {
        next.push(part);
        continue;
      }
      const pieces = part.split(sentinel.token);
      if (pieces.length === 1) {
        next.push(part);
        continue;
      }
      pieces.forEach((piece, index) => {
        if (index > 0)
          next.push(
            <SentinelMark
              key={"sentinel-" + key++}
              segment={sentinel.segment}
              attachmentsById={attachmentsById}
            />,
          );
        if (piece.length > 0) next.push(piece);
      });
    }
    parts = next;
  }
  return parts.length === 1 && typeof parts[0] === "string" ? text : parts;
}

/** 回填成与切片路径完全相同的标记：测试钩子、类名与文本都不变。 */
function SentinelMark({
  segment,
  attachmentsById,
}: {
  segment: MessageSegment;
  attachmentsById: ReadonlyMap<string, Attachment>;
}) {
  if (segment.skill) {
    return (
      <span data-testid="message-skill" className="markdown-chip">
        <Icon as={BookOpen} size={13} className="markdown-chip__icon" />
        {/* 技能芯片与输入区同一副样：图标加名字，正文里那个 `📖` 不再重复一遍。 */}
        <span className="markdown-chip__name">{segment.skill.name}</span>
      </span>
    );
  }
  if (segment.span) {
    return (
      <span
        data-testid="message-mention"
        data-member-kind={segment.span.memberKind}
        data-member-id={segment.span.memberId}
        className="markdown-chip"
      >
        <Icon as={AtSign} size={13} className="markdown-chip__icon" />
        {/* 芯片用 @ 图标表达点名，正文里那个 `@` 不再重复一遍。 */}
        <span className="markdown-chip__name">{segment.text.replace(/^@/u, "")}</span>
      </span>
    );
  }
  if (segment.attachment) {
    const attachment = attachmentsById.get(segment.attachment.attachmentId);
    return attachment ? (
      <AttachmentRefChip attachment={attachment} />
    ) : (
      <AttachmentMissingRef attachmentId={segment.attachment.attachmentId} />
    );
  }
  return <>{segment.text}</>;
}
