import { HeadContent, Link, Scripts, createRootRoute } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { RouteReadError } from "../components/layout/route-error";
import { PwaRegistration } from "../components/layout/connectivity-status";
import { APP_VERSION } from "../contracts/version";
import { THEME_COLOR } from "../lib/pwa";
import { usePageTitle } from "../lib/page-title";
import { THEME_INIT_SCRIPT } from "../lib/theme";
import appCss from "../styles.css?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      // 窄屏按真实设备宽度布局，并给输入区留出 safe-area 空间。
      { name: "viewport", content: "width=device-width, initial-scale=1, viewport-fit=cover" },
      { title: "Sprout Mio" },
      { name: "application-name", content: "sprout-mio" },
      { name: "theme-color", content: THEME_COLOR.light },
      // 本站自带浅暗两套主题：先声明支持，再由首屏脚本落成实际生效的那一套。
      // Dark Reader 一类扩展读这条 meta，看到 dark 就不会再反色一遍。
      { name: "color-scheme", content: "light" },
      { name: "darkreader-lock", content: "" },
      { name: "application-version", content: APP_VERSION },
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      { rel: "manifest", href: "/manifest.webmanifest" },
      { rel: "icon", type: "image/png", sizes: "192x192", href: "/icons/icon-192.png" },
      { rel: "icon", type: "image/png", sizes: "512x512", href: "/icons/icon-512.png" },
      { rel: "apple-touch-icon", href: "/icons/icon-192.png" },
    ],
    // 首屏样式前应用已保存的主题，避免浅色闪一下再变暗。
    scripts: [{ children: THEME_INIT_SCRIPT }],
  }),
  errorComponent: RouteReadError,
  notFoundComponent: NotFoundPage,
  shellComponent: RootDocument,
});

function NotFoundPage() {
  usePageTitle("页面不存在");
  return (
    <main className="mx-auto max-w-xl px-6 py-16">
      <h1 className="text-2xl font-semibold">页面不存在</h1>
      <Link to="/" className="mt-4 inline-block underline">
        返回首页
      </Link>
    </main>
  );
}

function RootDocument({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN">
      <head>
        <HeadContent />
      </head>
      <body>
        <PwaRegistration />
        {children}
        <Scripts />
      </body>
    </html>
  );
}
