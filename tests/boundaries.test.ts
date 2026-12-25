import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";

const sourceRoot = fileURLToPath(new URL("../src", import.meta.url));
const contractsRoot = join(sourceRoot, "contracts");

function sourceFiles(directory = sourceRoot, pattern = /\.(?:ts|tsx|css)$/): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path, pattern);
    return pattern.test(entry.name) ? [path] : [];
  });
}

const filesWithoutComments = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const importsIn = (text: string) =>
  [...text.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]);

describe("模块边界", () => {
  it("共享契约只依赖 zod、契约内部与纯 token 工具，不含 React、数据库、认证与后台 runtime", () => {
    const violations = sourceFiles(contractsRoot, /\.ts$/).flatMap((file) => {
      const rel = relative(sourceRoot, file);
      return importsIn(readFileSync(file, "utf8"))
        .filter((specifier) => {
          if (specifier === "zod") return false;
          if (specifier.startsWith("./") || specifier.endsWith("/contracts")) return false;
          if (specifier === "../lib/skill-token") return false;
          return true;
        })
        .map((specifier) => `${rel} imports ${specifier}`);
    });
    expect(violations, "共享契约把服务端依赖移入 src/server 或 src/domain").toEqual([]);
  });

  it("配置解析位于 src/lib/config.ts，不导入数据库、认证与后台 runtime", () => {
    const text = readFileSync(join(sourceRoot, "lib/config.ts"), "utf8");
    const forbidden = importsIn(text).filter((specifier) =>
      /(?:^|\/)(?:db|auth|server|domain)(?:\/|$)/.test(specifier),
    );
    expect(forbidden, "配置解析只能依赖纯函数与契约，连接由启动边界打开").toEqual([]);
  });

  it("产品组件、路由与开发演示不导入数据库、认证或归档原型", () => {
    const violations = sourceFiles()
      .filter((file) => /^(?:components|routes)\//.test(relative(sourceRoot, file)))
      .flatMap((file) => {
        const rel = relative(sourceRoot, file);
        return importsIn(readFileSync(file, "utf8"))
          .filter((specifier) => /(?:^|\/)(?:db|lib\/auth)(?:\/|$)|design\/archive/.test(specifier))
          .map((specifier) => `${rel} imports ${specifier}`);
      });
    expect(violations, "数据库与认证访问留在 server function 或 server 边界内").toEqual([]);
  });

  it("产品模块不导入开发演示 fixture 或模拟服务", () => {
    const violations = sourceFiles()
      .filter((file) => !relative(sourceRoot, file).startsWith("dev/"))
      .flatMap((file) => {
        const rel = relative(sourceRoot, file);
        return importsIn(readFileSync(file, "utf8"))
          .filter(
            (specifier) =>
              /(?:^|\/)dev(?:\/|$)/.test(specifier) && !specifier.includes("node_modules"),
          )
          .map((specifier) => `${rel} imports ${specifier}`);
      });
    expect(violations, "演示 fixture 与场景入口不能进入正式产品模块").toEqual([]);
  });
});

describe("样式边界", () => {
  const componentFiles = sourceFiles().filter((file) => {
    const rel = relative(sourceRoot, file);
    return (rel.startsWith("components/") || rel.startsWith("routes/")) && !/\.test\./.test(rel);
  });

  it("组件与路由不写 hex、rgb、oklch 色值，颜色由 theme.css 的语义 token 提供", () => {
    const violations = componentFiles.flatMap((file) => {
      const text = filesWithoutComments(readFileSync(file, "utf8"));
      const matches = text.match(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\boklch\(/g) ?? [];
      return matches.map((match) => `${relative(sourceRoot, file)}: ${match}`);
    });
    expect(violations, "把颜色加入 src/theme.css 的语义 token，组件只引用语义类").toEqual([]);
  });

  it("组件与路由不使用 Tailwind 默认色板或基础色板变量绕开语义层", () => {
    const palette =
      /\b(?:text|bg|border|ring|from|to|via|fill|stroke|outline|divide|placeholder)-(?:gray|slate|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-[0-9]{2,3}\b/g;
    const baseVars =
      /var\(--(?:bg|fg|fg-2|meta|surface|surface-warm|accent|accent-on|success|warn|danger)\b/g;
    const violations = componentFiles.flatMap((file) => {
      const rel = relative(sourceRoot, file);
      const text = filesWithoutComments(readFileSync(file, "utf8"));
      return [
        ...[...(text.match(palette) ?? [])].map((match) => `${rel}: ${match} 改用语义 token`),
        ...[...(text.match(baseVars) ?? [])].map((match) => `${rel}: ${match} 改用语义 token`),
      ];
    });
    expect(
      violations,
      "使用 src/theme.css 的语义 token 类，如 bg-background、text-muted-foreground",
    ).toEqual([]);
  });

  it("不使用 bg-accent 作为中性悬停，悬停使用 bg-hover 或组件变体", () => {
    const violations = componentFiles.flatMap((file) => {
      const rel = relative(sourceRoot, file);
      const text = filesWithoutComments(readFileSync(file, "utf8"));
      return [...text.matchAll(/\b(?:[a-z-]+:)?bg-accent\b/g)].map(
        (match) => `${rel}: ${match[0]} 改用 bg-hover 或对应组件变体`,
      );
    });
    expect(violations).toEqual([]);
  });

  it("只有 src/theme.css 定义颜色 token，styles.css 不成为第二个 token 文件", () => {
    const violations = sourceFiles()
      .filter((file) => !file.endsWith("theme.css"))
      .flatMap((file) => {
        const rel = relative(sourceRoot, file);
        const text = filesWithoutComments(readFileSync(file, "utf8"));
        const matches =
          text.match(
            /--(?:color-[a-z0-9-]+|(?:bg|fg|fg-2|meta|surface|surface-warm|accent|accent-on|success|warn|danger|background|foreground|popover|card|secondary|muted-foreground|border|input|ring|sidebar|primary|destructive|overlay|hover|selected|status-[a-z-]+|shadow-[a-z-]+))\s*:/g,
          ) ?? [];
        return matches.map((match) => `${rel}: ${match} 移入 src/theme.css`);
      });
    expect(violations).toEqual([]);
  });
});

describe("布局断点", () => {
  it("共享布局使用 901 / 1200 断点常量，不散落 Tailwind 默认断点前缀", () => {
    const defaultBreakpoint = /\b(?:md|lg|xl|2xl):[a-z-[]/g;
    const violations = sourceFiles()
      .filter((file) => /\.tsx$/.test(file) && !relative(sourceRoot, file).startsWith("dev/"))
      .flatMap((file) => {
        const rel = relative(sourceRoot, file);
        const text = filesWithoutComments(readFileSync(file, "utf8"));
        return [...(text.match(defaultBreakpoint) ?? [])].map(
          (match) => `${rel}: ${match} 改用 desktop:/wide: 或共享布局常量`,
        );
      });
    expect(violations).toEqual([]);
  });
});
