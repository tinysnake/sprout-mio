import { useMemo } from "react";
import themeCss from "../../theme.css?raw";
import { useTheme } from "../../lib/theme";

/**
 * 审批卡里的模型 HTML 只许「看」：不执行脚本、不提交表单、不加载网络资源。
 * iframe 完全沙箱化（sandbox 无任何令牌）+ 严格 CSP + 父层禁用指针事件，
 * 所以源 HTML 里的脚本、内联事件、链接和表单都不会生效。
 */
const APPROVAL_HTML_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "script-src 'none'",
  "form-action 'none'",
  "frame-src 'none'",
  "connect-src 'none'",
  "base-uri 'none'",
].join("; ");

const FONT_TOKENS =
  ':root{--font-sans:var(--font-body);--font-mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,monospace}';

const BASE_CSS =
  "html{box-sizing:border-box;margin:0;padding:8px;background:var(--background);color:var(--foreground);" +
  "font-family:var(--font-sans);font-size:13px;line-height:1.5;-webkit-font-smoothing:antialiased;}" +
  "body{margin:0}" +
  "a,button,input,select,textarea,label{pointer-events:none!important}" +
  "a{color:inherit;text-decoration:none}" +
  "img{max-width:100%;height:auto}" +
  "code,kbd,pre,samp{font-family:var(--font-mono)}";

function isolatedDocument(source: string, dark: boolean): string {
  const appearance = dark ? "dark" : "light";
  return (
    `<!doctype html><html class="${dark ? "dark" : ""}"><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${APPROVAL_HTML_CSP}">` +
    `<meta name="color-scheme" content="${appearance}">` +
    `<style>${FONT_TOKENS}${themeCss}${BASE_CSS}</style>` +
    `</head><body>${source}</body></html>`
  );
}

export function ApprovalHtmlFrame({
  source,
  title,
  height = 96,
  compact = false,
}: {
  source: string;
  title?: string;
  height?: number;
  compact?: boolean;
}) {
  const { theme } = useTheme();
  const srcDoc = useMemo(() => isolatedDocument(source, theme === "dark"), [source, theme]);
  return (
    <iframe
      data-testid="approval-html-frame"
      title={title ?? "审批题目 HTML"}
      sandbox=""
      referrerPolicy="no-referrer"
      loading="lazy"
      srcDoc={srcDoc}
      className="pointer-events-none block w-full rounded-control border border-border bg-background"
      style={{ height: compact ? Math.min(height, 44) : height }}
    />
  );
}
