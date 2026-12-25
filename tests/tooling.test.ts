import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import { APP_VERSION, CONTRACT_VERSION } from "../src/contracts/version";

const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const sourceRoot = fileURLToPath(new URL("../src", import.meta.url));
function sourceFiles(directory = sourceRoot): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") || entry.name.endsWith(".tsx") ? [path] : [];
  });
}

describe("工具链接口门禁", () => {
  it("应用版本与 package.json 一致，Worker 与 extension 的 --version 输出不会漂移", () => {
    expect(APP_VERSION).toBe(packageJson.version);
    expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("契约版本是正整数，消费者可据此识别载荷版本", () => {
    expect(Number.isInteger(CONTRACT_VERSION)).toBe(true);
    expect(CONTRACT_VERSION).toBeGreaterThan(0);
  });

  it("参与判断的时间只能注入，不能就地读时钟", () => {
    const reads = sourceFiles()
      .map((file) => ({
        file: relative(sourceRoot, file),
        reads: readFileSync(file, "utf8").match(/Date\.now\(\)/g)?.length ?? 0,
      }))
      .filter(({ reads }) => reads > 0);
    expect(reads).toEqual([]);
  });
});
