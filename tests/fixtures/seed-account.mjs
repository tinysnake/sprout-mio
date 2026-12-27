import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const accounts = fileURLToPath(new URL("./accounts.ts", import.meta.url));
const script = `
const { createTestAccount } = await import(process.env.SPROUT_SEED_ACCOUNTS_MODULE);
const { tag, options } = JSON.parse(process.env.SPROUT_SEED_ACCOUNT);
const account = await createTestAccount(tag, options);
const cookie = account.headers.get("cookie");
if (!cookie) throw new Error("fixture account " + tag + " returned no session cookie");
process.stdout.write(JSON.stringify({ cookie, userId: account.userId }) + "\\n");
`;

export function seedTestAccount(env, tag, options = {}) {
  const normalized = Object.fromEntries(
    Object.entries(env)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, String(value)]),
  );
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", script],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ...normalized,
        SPROUT_SEED_ACCOUNTS_MODULE: pathToFileURL(accounts).href,
        SPROUT_SEED_ACCOUNT: JSON.stringify({ tag, options }),
        NO_COLOR: "1",
      },
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `fixture account ${tag} seed failed (exit ${result.status}): ${(result.stderr || result.stdout).trim()}`,
    );
  }
  const line = result.stdout.trim().split("\n").at(-1);
  if (!line) throw new Error(`fixture account ${tag} seed returned no data`);
  return JSON.parse(line);
}
