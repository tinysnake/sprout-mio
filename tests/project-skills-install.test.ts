import { afterAll, expect, it } from "vite-plus/test";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const directory = mkdtempSync(join(tmpdir(), "project-skills-install-"));
process.env.DATABASE_URL = join(directory, "core.sqlite");
process.env.SPROUT_PI_DATA_DIR = join(directory, "pi");
process.env.SPROUT_REPO_DIR = join(directory, "repos");
process.env.SPROUT_PI_ENABLED = "false";
process.env.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
process.env.NODE_ENV = "test";
process.env.APP_ORIGIN = "http://localhost:3000";
process.env.PI_CODING_AGENT_DIR = join(directory, "agent");

const { migrateDatabase } = await import("../src/db/migrate");
migrateDatabase();
const { sqlite } = await import("../src/db");
const { createTestAccount } = await import("./fixtures/accounts");
const { createProject } = await import("../src/domain/project");
const { getProjectProfile, updateProjectProfile } = await import("../src/domain/project-config");
const {
  ProjectSkillsError,
  inspectProjectSkillsZip,
  installProjectSkillsZip,
  installProjectSkillsFromNpx,
  setProjectGlobalSkillsEnabled,
} = await import("../src/domain/project-skills");
const { projectPiProfileDirectory } = await import("../src/lib/pi-instance-path");
const boundaries = await import("../src/server/functions/project-skills");

const userA = await createTestAccount("skills-install-a");
const userB = await createTestAccount("skills-install-b");
const ctxA = { userId: userA.userId, requestId: "req_skills_install_a" };
const ctxB = { userId: userB.userId, requestId: "req_skills_install_b" };
const projectA = createProject({ name: "Install A" }, ctxA);
const projectB = createProject({ name: "Install B" }, ctxB);

afterAll(() => {
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
});

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let value = 0xffffffff;
  for (const byte of data) value = CRC_TABLE[(value ^ byte) & 0xff]! ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

type ZipFixtureEntry = {
  name: string;
  data?: string | Buffer;
  mode?: number;
};

function buildZip(entries: ZipFixtureEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const directory = entry.name.endsWith("/");
    const data = directory ? Buffer.alloc(0) : Buffer.from(entry.data ?? "");
    const mode = entry.mode ?? (directory ? 0o040755 : 0o100644);
    const checksum = directory ? 0 : crc32(data);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);
    const localOffset = offset;
    offset += local.length + data.length;
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(localOffset, 42);
    name.copy(central, 46);
    locals.push(local, data);
    centrals.push(central);
  }
  const centralDirectory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralDirectory, eocd]);
}

const skillMarkdown = (name: string, description = "fixture skill", body = "BODY") =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;
const base64Zip = (entries: ZipFixtureEntry[]) => buildZip(entries).toString("base64");
type ProjectSkillsErrorType = InstanceType<typeof ProjectSkillsError>;

async function expectProjectSkillsErrorAsync(
  operation: () => Promise<unknown>,
  code: "validation_failed" | "not_found" | "internal" = "validation_failed",
): Promise<ProjectSkillsErrorType> {
  try {
    await operation();
  } catch (error) {
    expect(error).toBeInstanceOf(ProjectSkillsError);
    expect((error as ProjectSkillsErrorType).code).toBe(code);
    return error as ProjectSkillsErrorType;
  }
  throw new Error("expected ProjectSkillsError");
}

it("per-project global toggle defaults off, persists, and survives unrelated profile updates", () => {
  const project = createProject({ name: "Toggle" }, ctxA);
  expect(getProjectProfile(project.id, ctxA).globalSkillsEnabled).toBe(false);
  expect(setProjectGlobalSkillsEnabled({ projectId: project.id, enabled: true }, ctxA)).toBe(true);
  expect(getProjectProfile(project.id, ctxA).globalSkillsEnabled).toBe(true);
  expect(
    sqlite
      .prepare("SELECT global_skills_enabled FROM project_profile WHERE project_id = ?")
      .get(project.id),
  ).toEqual({ global_skills_enabled: 1 });
  updateProjectProfile(project.id, { defaultBranch: "dev" }, ctxA);
  expect(getProjectProfile(project.id, ctxA).globalSkillsEnabled).toBe(true);
  expect(setProjectGlobalSkillsEnabled({ projectId: project.id, enabled: false }, ctxA)).toBe(
    false,
  );
  expect(getProjectProfile(project.id, ctxA).globalSkillsEnabled).toBe(false);
  expect(() =>
    setProjectGlobalSkillsEnabled({ projectId: project.id, enabled: true }, ctxB),
  ).toThrow();
});

it("inspections and installs validate skills-spec and ZIP safety before changing the project", async () => {
  const project = createProject({ name: "Zip" }, ctxA);
  const validArchive = base64Zip([
    { name: "alpha/", mode: 0o040755 },
    {
      name: "alpha/SKILL.md",
      data: skillMarkdown("alpha-skill", "first skill", "ALPHA_BODY"),
    },
    { name: "alpha/references/guide.md", data: "guide reference" },
    { name: "beta/SKILL.md", data: skillMarkdown("beta-skill") },
  ]);
  const inspected = inspectProjectSkillsZip(
    { projectId: project.id, archiveBase64: validArchive },
    ctxA,
  );
  expect(inspected.valid).toBe(true);
  expect(inspected.skills.map((skill) => skill.name)).toEqual(["alpha-skill", "beta-skill"]);

  const installed = await installProjectSkillsZip(
    { projectId: project.id, archiveBase64: validArchive },
    ctxA,
  );
  expect(installed).toEqual(["alpha-skill", "beta-skill"]);
  const skillsDirectory = join(projectPiProfileDirectory(project.id), "skills");
  expect(readFileSync(join(skillsDirectory, "alpha-skill/SKILL.md"), "utf8")).toContain(
    "ALPHA_BODY",
  );
  expect(readFileSync(join(skillsDirectory, "alpha-skill/references/guide.md"), "utf8")).toBe(
    "guide reference",
  );
  expect(
    readdirSync(join(projectPiProfileDirectory(project.id))).some((name) =>
      name.startsWith(".skills-staging-"),
    ),
  ).toBe(false);

  const rootArchive = base64Zip([{ name: "SKILL.md", data: skillMarkdown("root-skill") }]);
  expect(
    await installProjectSkillsZip({ projectId: project.id, archiveBase64: rootArchive }, ctxA),
  ).toEqual(["root-skill"]);

  const rejections: [string, string, string][] = [
    [
      "path traversal",
      base64Zip([{ name: "../evil/SKILL.md", data: skillMarkdown("evil") }]),
      "..",
    ],
    [
      "absolute path",
      base64Zip([{ name: "/evil/SKILL.md", data: skillMarkdown("evil") }]),
      "绝对路径",
    ],
    [
      "symlink",
      base64Zip([
        { name: "alpha/SKILL.md", data: skillMarkdown("alpha-skill") },
        { name: "alpha/link", data: "/etc/passwd", mode: 0o120777 },
      ]),
      "符号链接",
    ],
    [
      "missing SKILL.md",
      base64Zip([{ name: "alpha/readme.md", data: "no skill manifest" }]),
      "未找到 SKILL.md",
    ],
    [
      "invalid frontmatter",
      base64Zip([{ name: "bad/SKILL.md", data: "---\nname: bad\n---\nmissing description\n" }]),
      "校验失败",
    ],
    [
      "invalid skill name",
      base64Zip([{ name: "Bad/SKILL.md", data: skillMarkdown("Bad_Name") }]),
      "校验失败",
    ],
    [
      "duplicate names",
      base64Zip([
        { name: "one/SKILL.md", data: skillMarkdown("same-name") },
        { name: "two/SKILL.md", data: skillMarkdown("same-name") },
      ]),
      "同名技能",
    ],
    [
      "nested skill folders",
      base64Zip([
        { name: "outer/SKILL.md", data: skillMarkdown("outer-skill") },
        { name: "outer/inner/SKILL.md", data: skillMarkdown("inner-skill") },
      ]),
      "不能嵌套",
    ],
    [
      "orphan file",
      base64Zip([
        { name: "alpha/SKILL.md", data: skillMarkdown("alpha-skill") },
        { name: "stray.txt", data: "orphan" },
      ]),
      "不属于任何技能",
    ],
  ];
  for (const [label, archiveBase64, message] of rejections) {
    const inspection = inspectProjectSkillsZip({ projectId: project.id, archiveBase64 }, ctxA);
    expect(inspection.valid, label).toBe(false);
    expect(inspection.error, label).toContain(message);
    await expectProjectSkillsErrorAsync(() =>
      installProjectSkillsZip({ projectId: project.id, archiveBase64 }, ctxA),
    );
  }
});

it("rejects oversized archives, entries, and file counts; failed installs keep previous skills", async () => {
  const project = createProject({ name: "Zip limits" }, ctxA);
  const stableArchive = base64Zip([
    { name: "stable/SKILL.md", data: skillMarkdown("stable", "stable desc", "STABLE_V1") },
  ]);
  await installProjectSkillsZip({ projectId: project.id, archiveBase64: stableArchive }, ctxA);

  const partialArchive = base64Zip([
    { name: "new-one/SKILL.md", data: skillMarkdown("new-one") },
    { name: "broken/SKILL.md", data: "---\nname: broken\n---\n" },
  ]);
  expect(
    inspectProjectSkillsZip({ projectId: project.id, archiveBase64: partialArchive }, ctxA).valid,
  ).toBe(false);
  await expectProjectSkillsErrorAsync(() =>
    installProjectSkillsZip({ projectId: project.id, archiveBase64: partialArchive }, ctxA),
  );
  const skillsDirectory = join(projectPiProfileDirectory(project.id), "skills");
  expect(existsSync(join(skillsDirectory, "new-one"))).toBe(false);
  expect(readFileSync(join(skillsDirectory, "stable/SKILL.md"), "utf8")).toContain("STABLE_V1");

  const tooMany = base64Zip([
    { name: "many/SKILL.md", data: skillMarkdown("many") },
    ...Array.from({ length: 200 }, (_, index) => ({
      name: `many/files/${index}.txt`,
      data: "x",
    })),
  ]);
  expect(
    inspectProjectSkillsZip({ projectId: project.id, archiveBase64: tooMany }, ctxA).error,
  ).toContain("文件过多");

  const hugeEntry = base64Zip([
    { name: "huge/SKILL.md", data: skillMarkdown("huge") },
    { name: "huge/blob.bin", data: Buffer.alloc(2 * 1024 * 1024 + 1, 1) },
  ]);
  expect(
    inspectProjectSkillsZip({ projectId: project.id, archiveBase64: hugeEntry }, ctxA).error,
  ).toContain("单个文件过大");

  expect(
    inspectProjectSkillsZip(
      { projectId: project.id, archiveBase64: Buffer.from("not a zip").toString("base64") },
      ctxA,
    ).error,
  ).toContain("不是有效的 ZIP 文件");

  const secondStableArchive = base64Zip([
    { name: "stable/SKILL.md", data: skillMarkdown("stable", "stable desc", "STABLE_V2") },
  ]);
  await installProjectSkillsZip(
    { projectId: project.id, archiveBase64: secondStableArchive },
    ctxA,
  );
  expect(readFileSync(join(skillsDirectory, "stable/SKILL.md"), "utf8")).toContain("STABLE_V2");
  expect(
    readdirSync(join(projectPiProfileDirectory(project.id))).some((name) =>
      name.startsWith(".skills-staging-"),
    ),
  ).toBe(false);
});

it("runs fake npx on the host with fixed argv, sanitized environment, and validated staging", async () => {
  const project = createProject({ name: "Npx" }, ctxA);
  const fakeBin = join(directory, "fake-bin");
  mkdirSync(fakeBin, { recursive: true });
  const fakeNpx = join(fakeBin, "npx");
  writeFileSync(
    fakeNpx,
    `#!/bin/sh
log_dir="$(dirname "$0")"
printf '%s\\n' "$@" > "$log_dir/args.txt"
env | sort > "$log_dir/env.txt"
pwd > "$log_dir/cwd.txt"
source=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "add" ]; then source="$arg"; fi
  prev="$arg"
done
case "$source" in
  fail-source) echo "\\033[31mfake npx boom\\033[0m" >&2; exit 2 ;;
  empty-source) exit 0 ;;
  link-source)
    mkdir -p .agents/skills/link-skill
    ln -s /etc/passwd .agents/skills/link-skill/SKILL.md
    exit 0 ;;
  *) ;;
esac
mkdir -p .agents/skills/fake-skill/nested
cat > .agents/skills/fake-skill/SKILL.md <<'SKILL'
---
name: fake-skill
description: installed from fake npx
---
FAKE_NPX_BODY
SKILL
echo nested > .agents/skills/fake-skill/nested/ref.txt
`,
  );
  chmodSync(fakeNpx, 0o755);
  const originalPath = process.env.PATH;
  const originalSecret = process.env.NPX_FAKE_SECRET;
  process.env.PATH = `${fakeBin}:${originalPath ?? ""}`;
  process.env.NPX_FAKE_SECRET = "do-not-leak";
  try {
    const installed = await installProjectSkillsFromNpx(
      { projectId: project.id, source: "verifier/repo" },
      ctxA,
    );
    expect(installed).toEqual(["fake-skill"]);
    expect(readFileSync(join(fakeBin, "args.txt"), "utf8").trim().split("\n")).toEqual([
      "--yes",
      "skills",
      "add",
      "verifier/repo",
      "--agent",
      "pi",
      "--skill",
      "*",
      "--copy",
      "--yes",
      "--no-gitignore",
      "--no-config",
      "--quiet",
    ]);
    const environment = readFileSync(join(fakeBin, "env.txt"), "utf8");
    expect(environment).toContain("DISABLE_TELEMETRY=1");
    expect(environment).toContain("DO_NOT_TRACK=1");
    expect(environment).toContain("NO_COLOR=1");
    expect(environment).toContain("CI=1");
    expect(environment).not.toContain("NPX_FAKE_SECRET");
    expect(environment).not.toContain("DATABASE_URL");
    const stagingCwd = readFileSync(join(fakeBin, "cwd.txt"), "utf8").trim();
    expect(stagingCwd.startsWith(projectPiProfileDirectory(project.id))).toBe(true);
    expect(existsSync(stagingCwd)).toBe(false);
    const skillsDirectory = join(projectPiProfileDirectory(project.id), "skills");
    expect(readFileSync(join(skillsDirectory, "fake-skill/SKILL.md"), "utf8")).toContain(
      "FAKE_NPX_BODY",
    );
    expect(readFileSync(join(skillsDirectory, "fake-skill/nested/ref.txt"), "utf8")).toBe(
      "nested\n",
    );

    for (const invalidSource of ["", "owner/repo extra", "-evil", "a".repeat(501)]) {
      rmSync(join(fakeBin, "args.txt"), { force: true });
      await expectProjectSkillsErrorAsync(() =>
        installProjectSkillsFromNpx({ projectId: project.id, source: invalidSource }, ctxA),
      );
      expect(existsSync(join(fakeBin, "args.txt"))).toBe(false);
    }

    const failed = await expectProjectSkillsErrorAsync(() =>
      installProjectSkillsFromNpx({ projectId: project.id, source: "fail-source" }, ctxA),
    );
    expect(failed.message).toContain("fake npx boom");
    expect(failed.message).not.toContain("\u001b");

    const empty = await expectProjectSkillsErrorAsync(() =>
      installProjectSkillsFromNpx({ projectId: project.id, source: "empty-source" }, ctxA),
    );
    expect(empty.message).toContain("没有生成项目技能目录");

    const link = await expectProjectSkillsErrorAsync(() =>
      installProjectSkillsFromNpx({ projectId: project.id, source: "link-source" }, ctxA),
    );
    expect(link.message).toContain("符号链接");
    expect(
      readdirSync(projectPiProfileDirectory(project.id)).some((name) =>
        name.startsWith(".npx-staging-"),
      ),
    ).toBe(false);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalSecret === undefined) delete process.env.NPX_FAKE_SECRET;
    else process.env.NPX_FAKE_SECRET = originalSecret;
  }
});

it("all server functions require a session and project ownership", async () => {
  const archiveBase64 = base64Zip([{ name: "guard/SKILL.md", data: skillMarkdown("guard-skill") }]);
  const calls = [
    (headers: Headers, projectId: string, requestId: string) =>
      boundaries.listProjectSkillsBoundary({ projectId }, headers, requestId),
    (headers: Headers, projectId: string, requestId: string) =>
      boundaries.setProjectGlobalSkillsEnabledBoundary(
        { projectId, enabled: true },
        headers,
        requestId,
      ),
    (headers: Headers, projectId: string, requestId: string) =>
      boundaries.inspectProjectSkillsZipBoundary({ projectId, archiveBase64 }, headers, requestId),
    (headers: Headers, projectId: string, requestId: string) =>
      boundaries.installProjectSkillsZipBoundary({ projectId, archiveBase64 }, headers, requestId),
    (headers: Headers, projectId: string, requestId: string) =>
      boundaries.installProjectSkillsNpxBoundary(
        { projectId, source: "verifier/repo" },
        headers,
        requestId,
      ),
  ];
  for (const [index, call] of calls.entries()) {
    const unauthenticated = await call(new Headers(), projectA.id, `req_skills_unauth_${index}`);
    expect(unauthenticated.ok).toBe(false);
    if (!unauthenticated.ok) expect(unauthenticated.error.code).toBe("unauthorized");
    const crossed = await call(userA.headers, projectB.id, `req_skills_cross_${index}`);
    expect(crossed.ok).toBe(false);
    if (!crossed.ok) expect(crossed.error.code).toBe("not_found");
  }
  expect(getProjectProfile(projectB.id, ctxB).globalSkillsEnabled).toBe(false);
  expect(existsSync(join(projectPiProfileDirectory(projectB.id), "skills"))).toBe(false);
  const projectBProfileDir = projectPiProfileDirectory(projectB.id);
  if (existsSync(projectBProfileDir))
    expect(readdirSync(projectBProfileDir).some((name) => name.startsWith(".npx-staging-"))).toBe(
      false,
    );

  const ownInspect = await boundaries.inspectProjectSkillsZipBoundary(
    { projectId: projectA.id, archiveBase64 },
    userA.headers,
    "req_skills_own_inspect",
  );
  expect(ownInspect.ok).toBe(true);
  if (ownInspect.ok) expect(ownInspect.data.skills[0]?.name).toBe("guard-skill");

  const invalidInput = await boundaries.installProjectSkillsNpxBoundary(
    { projectId: projectA.id, source: "-password" },
    userA.headers,
    "req_skills_invalid_source",
  );
  expect(invalidInput.ok).toBe(false);
  if (!invalidInput.ok) {
    expect(invalidInput.error.code).toBe("validation_failed");
    expect(invalidInput.fieldErrors?.source).toBeTruthy();
  }
});
