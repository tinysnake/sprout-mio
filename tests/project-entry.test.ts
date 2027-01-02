import { expect, it } from "vite-plus/test";
import {
  LAST_PROJECT_STORAGE_KEY,
  projectEntryView,
  readLastProjectId,
  rememberLastProject,
  resolveLastProjectId,
  type ProjectStorage,
} from "../src/lib/last-project";

function memoryStorage(initial: Record<string, string> = {}): ProjectStorage {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

it("persists the most recently selected project id", () => {
  const storage = memoryStorage();
  expect(readLastProjectId(storage)).toBeNull();

  rememberLastProject("prj_11111111", storage);
  expect(storage.getItem(LAST_PROJECT_STORAGE_KEY)).toBe("prj_11111111");
  expect(readLastProjectId(storage)).toBe("prj_11111111");

  rememberLastProject("prj_22222222", storage);
  expect(readLastProjectId(storage)).toBe("prj_22222222");
});

it("treats missing, blank, and unavailable storage as no saved project", () => {
  expect(readLastProjectId(memoryStorage({ [LAST_PROJECT_STORAGE_KEY]: "   " }))).toBeNull();
  const unavailable: ProjectStorage = {
    getItem: () => {
      throw new Error("storage unavailable");
    },
    setItem: () => {
      throw new Error("storage unavailable");
    },
  };
  expect(readLastProjectId(unavailable)).toBeNull();
  expect(() => rememberLastProject("prj_11111111", unavailable)).not.toThrow();
});

it("restores a saved project only when it is still visible to the current account", () => {
  const projects = [{ id: "prj_11111111" }, { id: "prj_22222222" }];
  expect(resolveLastProjectId(projects, "prj_22222222")).toBe("prj_22222222");
  expect(resolveLastProjectId(projects, "prj_33333333")).toBeNull();
  expect(resolveLastProjectId(projects, null)).toBeNull();
  expect(resolveLastProjectId([], "prj_11111111")).toBeNull();
});

it("opens Inbox only when there is unread inbox content", () => {
  expect(projectEntryView(true)).toBe("inbox");
  expect(projectEntryView(false)).toBe("chats");
});
