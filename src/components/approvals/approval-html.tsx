import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import themeCss from "../../theme.css?raw";
import { useTheme } from "../../lib/theme";

// Scripts, navigation and network access are disabled. The parent can measure
// the static document through the same-origin sandbox permission.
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
}: {
  source: string;
  title?: string;
  height?: number;
}) {
  const { theme } = useTheme();
  const frame = useRef<HTMLIFrameElement>(null);
  const observer = useRef<ResizeObserver | null>(null);
  const [measured, setMeasured] = useState<{ source: string; height: number } | null>(null);
  const srcDoc = useMemo(() => isolatedDocument(source, theme === "dark"), [source, theme]);
  const onLoad = useCallback(() => {
    observer.current?.disconnect();
    const document = frame.current?.contentDocument;
    if (!document?.body) return;
    const body = document.body;
    const measure = () => {
      const bounds = body.getBoundingClientRect();
      const padding =
        parseFloat(
          document.defaultView?.getComputedStyle(document.documentElement).paddingBottom ?? "0",
        ) || 0;
      const nextHeight = Math.max(
        32,
        Math.min(
          20_000,
          Math.ceil(bounds.top + Math.max(body.scrollHeight, bounds.height) + padding + 2),
        ),
      );
      setMeasured((current) =>
        current?.source === source && current.height === nextHeight
          ? current
          : { source, height: nextHeight },
      );
    };
    observer.current = new ResizeObserver(measure);
    observer.current.observe(body);
    measure();
  }, [source]);
  useEffect(() => () => observer.current?.disconnect(), []);
  return (
    <iframe
      ref={frame}
      data-testid="approval-html-frame"
      title={title ?? "审批题目 HTML"}
      sandbox="allow-same-origin"
      onLoad={onLoad}
      referrerPolicy="no-referrer"
      loading="lazy"
      srcDoc={srcDoc}
      className="pointer-events-none block w-full rounded-control border border-border bg-background"
      style={{ height: measured?.source === source ? measured.height : height }}
    />
  );
}
