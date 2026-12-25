import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vite-plus/test";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

it("persists Pi request usage through runner frames, dedupes, and keeps unknown explicit", async () => {
  const directory = mkdtempSync(join(tmpdir(), "sprout-pi-usage-test-"));
  directories.push(directory);
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--import", "tsx", resolve("tests/fixtures/pi-request-usage.ts")],
    {
      env: {
        ...process.env,
        NODE_ENV: "test",
        DATABASE_URL: join(directory, "usage.sqlite"),
      },
      timeout: 60000,
      maxBuffer: 2 * 1024 * 1024,
    },
  );
  expect(stdout).toContain("PASS pi request usage behavior");
});

describe("pi_request_usage 数据库约束", () => {
  function database() {
    const directory = mkdtempSync(join(tmpdir(), "sprout-pi-usage-db-"));
    directories.push(directory);
    const sqlite = new Database(join(directory, "usage.sqlite"));
    sqlite.pragma("foreign_keys = OFF");
    migrate(drizzle(sqlite), { migrationsFolder: resolve("drizzle") });
    sqlite.pragma("foreign_keys = ON");
    sqlite
      .prepare(
        "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,0,1,1)",
      )
      .run("usr_usage_constraints", "Usage", "usage-constraints@example.test");
    sqlite
      .prepare("INSERT INTO project(id,name,created_by) VALUES (?,?,?)")
      .run("prj_usage_constraints", "Usage Constraints", "usr_usage_constraints");
    sqlite
      .prepare(
        "INSERT INTO chat(id,project_id,kind,owner_kind,owner_id,created_by) VALUES (?,?,'crew','human',?,?)",
      )
      .run(
        "cht_usage_constraints",
        "prj_usage_constraints",
        "usr_usage_constraints",
        "usr_usage_constraints",
      );
    sqlite
      .prepare("INSERT INTO agent_profile(id,name,created_by) VALUES (?,?,?)")
      .run("apf_usage_constraints", "Usage Agent", "usr_usage_constraints");
    sqlite
      .prepare(
        "INSERT INTO agent_instance(id,agent_profile_id,chat_id,project_id) VALUES (?,?,?,?)",
      )
      .run(
        "ins_usage_constraints",
        "apf_usage_constraints",
        "cht_usage_constraints",
        "prj_usage_constraints",
      );
    sqlite
      .prepare(
        "INSERT INTO agent_run(id,side,instance_id,project_id,chat_id,request_id,status,started_at,session_id) VALUES (?,'working',?,?,?,?,'running',1,?)",
      )
      .run(
        "run_usage_constraints",
        "ins_usage_constraints",
        "prj_usage_constraints",
        "cht_usage_constraints",
        "req_usage_constraints",
        "ses_usage_constraints",
      );
    let sequence = 0;
    const base = {
      run_id: "run_usage_constraints",
      instance_id: "ins_usage_constraints",
      side: "working",
      session_id: "ses_usage_constraints",
      project_id: "prj_usage_constraints",
      chat_id: "cht_usage_constraints",
      turn_index: 1,
      request_index: 1,
      assistant_message_id: null,
      provider: "openrouter",
      model: "vendor/model",
      requested_at: null,
      stop_reason: null,
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      total_tokens: null,
      reasoning_tokens: null,
      cost_input: null,
      cost_output: null,
      cost_cache_read: null,
      cost_cache_write: null,
      cost_total: null,
      cost_total_from_provider: null,
      cost_source: "unknown",
      recorded_at: 1,
    };
    const columns = Object.keys(base);
    const insert = (overrides: Record<string, unknown> = {}) => {
      sequence += 1;
      const row = { ...base, request_index: sequence, ...overrides };
      sqlite
        .prepare(
          `INSERT INTO pi_request_usage (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
        )
        .run(...columns.map((column) => row[column as keyof typeof row]));
    };
    return {
      sqlite,
      insert,
      rows: () =>
        sqlite.prepare("SELECT * FROM pi_request_usage ORDER BY request_index").all() as Record<
          string,
          unknown
        >[],
    };
  }

  it("接受合法的未知、目录估算与 provider 上报组合", () => {
    const { insert, rows, sqlite } = database();
    try {
      insert();
      insert({
        turn_index: 2,
        input_tokens: 10,
        output_tokens: 5,
        cache_read_tokens: 2,
        cache_write_tokens: 1,
        total_tokens: 18,
        reasoning_tokens: 0,
        cost_input: 0.001,
        cost_output: 0.002,
        cost_cache_read: 0.0003,
        cost_cache_write: 0.0001,
        cost_total: 0.0034,
        cost_total_from_provider: 0,
        cost_source: "catalog",
        assistant_message_id: "entry-1",
        requested_at: 1_700_000_000_000,
      });
      insert({
        turn_index: 3,
        input_tokens: 100,
        output_tokens: 20,
        cache_read_tokens: 30,
        cache_write_tokens: 4,
        total_tokens: 154,
        reasoning_tokens: 8,
        cost_total: 0.5,
        cost_total_from_provider: 1,
        cost_source: "provider",
      });
      insert({
        turn_index: 4,
        cost_input: 0,
        cost_output: 0,
        cost_cache_read: 0,
        cost_cache_write: 0,
        cost_total: 0.5,
        cost_total_from_provider: 1,
        cost_source: "provider",
      });
      expect(rows()).toHaveLength(4);
    } finally {
      sqlite.close();
    }
  });

  it("直接 SQL 反证：保留 NULL 时每项可空 CHECK 都拒绝非法组合", () => {
    const { insert, sqlite } = database();
    try {
      const invalid: { label: string; constraint: string; values: Record<string, unknown> }[] = [
        {
          label: "部分 token 字段",
          constraint: "pi_request_usage_tokens_check",
          values: { total_tokens: 5 },
        },
        {
          label: "未知 token 时带 reasoning",
          constraint: "pi_request_usage_tokens_check",
          values: { reasoning_tokens: 1 },
        },
        {
          label: "负 token",
          constraint: "pi_request_usage_tokens_check",
          values: {
            input_tokens: -1,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 0,
          },
        },
        {
          label: "非整数 token",
          constraint: "pi_request_usage_tokens_check",
          values: {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 1.5,
          },
        },
        {
          label: "部分费用分项",
          constraint: "pi_request_usage_cost_components_check",
          values: {
            cost_input: 0,
            cost_total: 0,
            cost_total_from_provider: 1,
            cost_source: "provider",
          },
        },
        {
          label: "负费用分项",
          constraint: "pi_request_usage_cost_components_check",
          values: {
            cost_input: -0.1,
            cost_output: 0,
            cost_cache_read: 0,
            cost_cache_write: 0,
            cost_total: 0,
            cost_total_from_provider: 0,
            cost_source: "catalog",
          },
        },
        {
          label: "负 provider 总费用",
          constraint: "pi_request_usage_cost_source_check",
          values: { cost_total: -1, cost_total_from_provider: 1, cost_source: "provider" },
        },
        {
          label: "unknown 带费用总额",
          constraint: "pi_request_usage_cost_source_check",
          values: { cost_total: 0 },
        },
        {
          label: "unknown 带来历标记",
          constraint: "pi_request_usage_cost_source_check",
          values: { cost_total_from_provider: 0 },
        },
        {
          label: "provider 缺总额",
          constraint: "pi_request_usage_cost_source_check",
          values: { cost_total_from_provider: 1, cost_source: "provider" },
        },
        {
          label: "provider 标记为 NULL 且总额非空",
          constraint: "pi_request_usage_cost_source_check",
          values: { cost_total: 0, cost_total_from_provider: null, cost_source: "provider" },
        },
        {
          label: "provider 标记为假",
          constraint: "pi_request_usage_cost_source_check",
          values: { cost_total: 0, cost_total_from_provider: 0, cost_source: "provider" },
        },
        {
          label: "catalog 标记为 NULL",
          constraint: "pi_request_usage_cost_source_check",
          values: {
            cost_input: 0,
            cost_output: 0,
            cost_cache_read: 0,
            cost_cache_write: 0,
            cost_total: 0,
            cost_total_from_provider: null,
            cost_source: "catalog",
          },
        },
        {
          label: "catalog 缺分项",
          constraint: "pi_request_usage_cost_source_check",
          values: { cost_total: 0, cost_total_from_provider: 0, cost_source: "catalog" },
        },
        {
          label: "catalog 缺总额",
          constraint: "pi_request_usage_cost_source_check",
          values: {
            cost_input: 0,
            cost_output: 0,
            cost_cache_read: 0,
            cost_cache_write: 0,
            cost_total_from_provider: 0,
            cost_source: "catalog",
          },
        },
        {
          label: "空白 assistantMessageId",
          constraint: "pi_request_usage_assistant_message_check",
          values: { assistant_message_id: "   " },
        },
        {
          label: "负 requestedAt",
          constraint: "pi_request_usage_requested_at_check",
          values: { requested_at: -1 },
        },
        {
          label: "requestedAt 类型错误",
          constraint: "pi_request_usage_requested_at_check",
          values: { requested_at: "yesterday" },
        },
        {
          label: "turnIndex 为零",
          constraint: "pi_request_usage_indices_check",
          values: { turn_index: 0 },
        },
        {
          label: "requestIndex 为零",
          constraint: "pi_request_usage_indices_check",
          values: { request_index: 0 },
        },
        {
          label: "非法 side",
          constraint: "pi_request_usage_side_check",
          values: { side: "other" },
        },
        {
          label: "空白 sessionId",
          constraint: "pi_request_usage_text_check",
          values: { session_id: "  " },
        },
      ];
      for (const testCase of invalid) {
        expect(
          () => insert(testCase.values),
          `${testCase.label} 应触发 ${testCase.constraint}`,
        ).toThrow(new RegExp(testCase.constraint));
      }
      expect(() => insert({ turn_index: 9, request_index: 9 })).not.toThrow();
      expect(() => insert({ turn_index: 9, request_index: 9 })).toThrow(/UNIQUE constraint failed/);
      // 合法对照：其余行都因非法组合被拒，表里只有最后一条合法行。
      expect(
        (sqlite.prepare("SELECT count(*) AS n FROM pi_request_usage").get() as { n: number }).n,
      ).toBe(1);
    } finally {
      sqlite.close();
    }
  });
});
