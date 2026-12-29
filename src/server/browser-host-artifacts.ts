import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function browserHostAppRoot(): string {
  let current = dirname(fileURLToPath(import.meta.url));
  while (true) {
    if (existsSync(join(current, "dist")) || existsSync(join(current, "src"))) return current;
    const parent = dirname(current);
    if (parent === current) return process.cwd();
    current = parent;
  }
}

export function browserHostArtifactPath(name: "main.js" | "host.zip"): string {
  return join(browserHostAppRoot(), "dist", "browser-host", name);
}
