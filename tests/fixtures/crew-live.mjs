import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

/** Live gates seed Crew through the same domain fixture as SQLite gates. */
export async function createCrewFixture(call, database, input) {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `
      import { sqlite } from "./src/db/index.ts";
      import { createCrewChat } from "./tests/fixtures/crew-chat.ts";
      const input = JSON.parse(process.env.CREW_FIXTURE_INPUT);
      const owner = sqlite.prepare("SELECT created_by, lead_profile_id FROM project WHERE id=?").get(input.projectId);
      if (!owner?.lead_profile_id) throw new Error("Project 缺少固定小助理 lead");
      const ctx = { userId: owner.created_by, requestId: "req_crew_fixture" };
      // 旧调用方仍可能传 initialOwner；Crew lead 固定为项目小助理，旧负责人只是普通成员。
      const { initialOwner: _legacyOwner, ...crewInput } = input;
      if (!crewInput.members.some((member) => member.kind === "agent" && member.id === owner.lead_profile_id))
        crewInput.members = [{ kind: "agent", id: owner.lead_profile_id }, ...crewInput.members];
      const crew = createCrewChat(input.projectId, crewInput, {kind:"human", userId:ctx.userId, ctx});
      if (crew.leadProfileId !== owner.lead_profile_id)
        throw new Error("Crew lead 必须固定为项目小助理");
      console.log(JSON.stringify({id: crew.id, leadProfileId: crew.leadProfileId}));
      sqlite.close();
    `,
    ],
    {
      env: { ...process.env, DATABASE_URL: database, CREW_FIXTURE_INPUT: JSON.stringify(input) },
      encoding: "utf8",
      timeout: 30000,
    },
  );
  assert.equal(result.status, 0, result.stderr || String(result.error));
  const { id } = JSON.parse(result.stdout.trim().split("\n").at(-1));
  return call("getChatFn", { chatId: id });
}
