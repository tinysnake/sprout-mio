import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

mkdirSync(".verify", { recursive: true });
const root = mkdtempSync(resolve(".verify/update-test-"));
const remote = join(root, "remote.git");
const runtimeRoot = join(root, "runtime");
const instanceDir = join(runtimeRoot, "prod");
const dataDir = join(instanceDir, "data");
const dbPath = join(dataDir, "sprout.sqlite");
const appDir = join(instanceDir, "app");
const stateDir = join(instanceDir, "state", "update");
const fakeBin = join(root, "bin");
const dispatchLog = join(root, "dispatch.log");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function commit(cwd: string, file: string, content: string, message: string): string {
  writeFileSync(join(cwd, file), content);
  git(cwd, "add", file);
  git(
    cwd,
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "--quiet",
    "-m",
    message,
  );
  return git(cwd, "rev-parse", "HEAD");
}

let firstSha = "";
let secondSha = "";
let update: typeof import("../src/server/update");

beforeAll(async () => {
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  // 站位的 systemd-run：记录参数后直接执行 -- 之后的命令，与真实派发同形。
  const fakeDispatch = join(fakeBin, "systemd-run");
  writeFileSync(
    fakeDispatch,
    `#!/usr/bin/env bash
printf '%s\\n' "$@" >> "${dispatchLog}"
while [[ "$#" -gt 0 && "$1" != "--" ]]; do shift; done
shift
exec "$@"
`,
  );
  chmodSync(fakeDispatch, 0o755);

  execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
  const seed = join(root, "seed");
  execFileSync("git", ["init", "--quiet", "-b", "main", seed]);
  firstSha = commit(seed, "app.txt", "one\n", "one");
  git(seed, "remote", "add", "origin", remote);
  git(seed, "push", "--quiet", "origin", "main");
  execFileSync("git", ["clone", "--quiet", remote, appDir]);

  // 远端主干再往前走一个提交，部署目录留在第一个提交。
  secondSha = commit(seed, "app.txt", "two\n", "two");
  git(seed, "push", "--quiet", "origin", "main");

  // app 里的部署脚本换成记录派发并写状态文件的假脚本，不真的构建。
  mkdirSync(join(appDir, "scripts", "deploy"), { recursive: true });
  writeFileSync(
    join(appDir, "scripts", "deploy", "stage-update.sh"),
    `#!/usr/bin/env bash
printf 'stage %s %s\\n' "$1" "$2" >> "${dispatchLog}"
printf '{"status":"staged","sha":"%s","error":"","updatedAt":1,"log":""}\\n' "$2" > "${stateDir}/stage.json"
`,
  );
  writeFileSync(
    join(appDir, "scripts", "deploy", "activate-update.sh"),
    `#!/usr/bin/env bash
printf 'activate %s\\n' "$1" >> "${dispatchLog}"
printf '{"status":"done","sha":"%s","previousSha":"%s","error":"","updatedAt":2,"backup":""}\\n' "${secondSha}" "${firstSha.slice(0, 8)}" > "${stateDir}/last.json"
`,
  );

  process.env.DATABASE_URL = dbPath;
  process.env.PATH = `${fakeBin}:${process.env.PATH ?? ""}`;
  mkdirSync(dataDir, { recursive: true });
  const { migrateDatabase } = await import("../src/db/migrate");
  migrateDatabase(dbPath);
  const { openDatabase } = await import("../src/db/connection");
  const connection = openDatabase(dbPath);
  const now = Math.floor(Date.now() / 1000);
  connection.sqlite.exec(`
    insert into user (id, name, email, email_verified, created_at, updated_at)
      values ('usr_t', 'T', 't@sprout.test', 1, ${now}, ${now});
    insert into project (id, name, created_by) values ('prj_t', 'P', 'usr_t');
    insert into chat (id, project_id, kind, title, owner_kind, owner_id, created_by)
      values ('cht_t', 'prj_t', 'crew', '修 Order 导出脚本的时区', 'human', 'usr_t', 'usr_t');
    insert into agent_profile (id, name, created_by) values ('pro_t', 'Reviewer', 'usr_t');
    insert into agent_instance (id, agent_profile_id, chat_id, project_id)
      values ('ins_t', 'pro_t', 'cht_t', 'prj_t');
    insert into agent_profile (id, name, created_by) values ('pro_t2', 'Worker', 'usr_t');
    insert into agent_instance (id, agent_profile_id, chat_id, project_id)
      values ('ins_t2', 'pro_t2', 'cht_t', 'prj_t');
    insert into agent_run (id, instance_id, chat_id, project_id, request_id, status, session_id, started_at)
      values ('run_running', 'ins_t', 'cht_t', 'prj_t', 'req_running', 'running', 'ses_running', ${now});
    insert into agent_run (id, instance_id, chat_id, project_id, request_id, status, session_id)
      values ('run_queued', 'ins_t2', 'cht_t', 'prj_t', 'req_queued', 'queued', 'ses_queued');
  `);
  connection.sqlite.close();

  update = await import("../src/server/update");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("部署实例识别", () => {
  it("只把运行根目录 data/sprout.sqlite 下的 prod、drill、dev 当作部署实例", () => {
    expect(update.instanceFromDatabaseUrl("./data/sprout.sqlite")).toBeNull();
    expect(update.instanceFromDatabaseUrl("/tmp/sprout/data/sprout.sqlite")).toBeNull();
    expect(update.instanceFromDatabaseUrl("/tmp/sprout/staging/data/sprout.sqlite")).toBeNull();
    expect(update.instanceFromDatabaseUrl("/tmp/sprout/prod/data/other.sqlite")).toBeNull();
    expect(update.instanceFromDatabaseUrl("/x/sprout-runtime/prod/data/sprout.sqlite")).toEqual({
      root: "/x/sprout-runtime",
      instance: "prod",
      dir: "/x/sprout-runtime/prod",
      appDir: "/x/sprout-runtime/prod/app",
    });
  });
});

describe("检查更新", () => {
  it("比对当前部署提交与远端主干，并带出运行中的 run", async () => {
    const record = await update.runCheck();
    expect(record?.deployedSha).toBe(firstSha);
    expect(record?.mainSha).toBe(secondSha);
    expect(record?.error).toBeNull();

    const status = await update.updateStatus();
    expect(status.available).toBe(true);
    expect(status.deployedSha).toBe(firstSha.slice(0, 8));
    expect(status.mainSha).toBe(secondSha.slice(0, 8));
    expect(status.updateAvailable).toBe(true);
    expect(status.runningRuns).toEqual([
      { id: "run_running", title: "修 Order 导出脚本的时区", agent: "Reviewer" },
    ]);
  });
});

describe("下载与激活", () => {
  it("下载把远端主干提交派给部署脚本，并留下 staging 状态", async () => {
    const result = await update.startDownload();
    expect(result).toEqual({ ok: true });
    expect(readFileSync(dispatchLog, "utf8")).toContain(`stage prod ${secondSha}`);
    const stage = JSON.parse(readFileSync(join(stateDir, "stage.json"), "utf8"));
    expect(stage.status).toBe("staged");
    expect(stage.sha).toBe(secondSha);
  });

  it("下载进行中拒绝重复下载", async () => {
    writeFileSync(
      join(stateDir, "stage.json"),
      JSON.stringify({ status: "staging", sha: secondSha, error: "", updatedAt: 1, log: "" }),
    );
    const result = await update.startDownload();
    expect(result).toMatchObject({ ok: false, code: "conflict" });
  });

  it("没有已下载的新版本时拒绝激活", async () => {
    writeFileSync(
      join(stateDir, "stage.json"),
      JSON.stringify({ status: "failed", sha: secondSha, error: "x", updatedAt: 1, log: "" }),
    );
    const result = await update.startActivate();
    expect(result).toEqual({ ok: false, code: "conflict", message: "没有已下载好的新版本" });
  });

  it("激活派发到部署脚本并带出实例名", async () => {
    writeFileSync(
      join(stateDir, "stage.json"),
      JSON.stringify({ status: "staged", sha: secondSha, error: "", updatedAt: 1, log: "" }),
    );
    mkdirSync(join(instanceDir, "app.next"), { recursive: true });
    const result = await update.startActivate();
    expect(result).toEqual({ ok: true });
    expect(readFileSync(dispatchLog, "utf8")).toContain("activate prod");
    const last = JSON.parse(readFileSync(join(stateDir, "last.json"), "utf8"));
    expect(last.status).toBe("done");
    expect(last.sha).toBe(secondSha);
  });
});
