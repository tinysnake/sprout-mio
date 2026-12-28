import { describe, expect, it } from "vite-plus/test";
import { HOST_CORE_TOOLS } from "../src/extension/host-tools";

describe("host tool surface", () => {
  it("keeps read-only host tools and excludes bash/edit/write", () => {
    for (const name of [
      "read",
      "grep",
      "find",
      "ls",
      "current_time",
      "sleep",
      "git_read",
      "codemode",
      "tool_search",
    ]) {
      expect(HOST_CORE_TOOLS).toContain(name);
    }
    for (const name of ["bash", "edit", "write"]) {
      expect(HOST_CORE_TOOLS).not.toContain(name);
    }
  });

  it("leaves web tools to Project extensions", () => {
    for (const name of ["web_search", "fetch_content", "source_check", "get_search_content"]) {
      expect(HOST_CORE_TOOLS).not.toContain(name);
    }
  });
});
