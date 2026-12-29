import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  liveProcessesFor,
  registerLocalProcess,
  unregisterLocalProcess,
} from "../src/server/local-sandbox";

describe("local process registry", () => {
  const ids = ["exe_a", "exe_b", "exe_c"];
  afterEach(() => {
    for (const id of ids) unregisterLocalProcess(id);
  });

  it("scopes live processes by both project and environment handle", () => {
    for (const [executionId, projectId] of [
      ["exe_a", "prj_a"],
      ["exe_b", "prj_b"],
      ["exe_c", "prj_a"],
    ] as const) {
      registerLocalProcess({
        executionId,
        projectId,
        environmentId: executionId === "exe_c" ? "ws_shared" : "ws_shared",
        pid: 100,
        pgid: 100,
        startToken: "1",
        command: executionId,
      });
    }
    expect(liveProcessesFor("prj_a", "ws_shared").map((entry) => entry.executionId)).toEqual([
      "exe_a",
      "exe_c",
    ]);
    expect(liveProcessesFor("prj_b", "ws_shared").map((entry) => entry.executionId)).toEqual([
      "exe_b",
    ]);
  });
});
