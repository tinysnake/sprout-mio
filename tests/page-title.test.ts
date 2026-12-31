import { expect, it } from "vite-plus/test";
import {
  AUTHED_ROUTE_ID,
  PROJECT_ROUTE_ID,
  fileNameFromPath,
  pageTitle,
  projectNameById,
  projectNameFromMatches,
  projectPageTitle,
  routeLoaderData,
  routeSearchString,
} from "../src/lib/page-title";

it("joins non-empty title parts with a hyphen", () => {
  expect(pageTitle("Chats", "Sprout")).toBe("Chats-Sprout");
  expect(pageTitle("  ", "Lulu", "", undefined, " Project ")).toBe("Lulu-Project");
  expect(pageTitle(undefined, null)).toBe("");
});

it("extracts the project name from the project route loader", () => {
  const matches = [
    { routeId: "/_authed", loaderData: { ok: true, data: [{ id: "project_1", name: "Mio" }] } },
    {
      routeId: PROJECT_ROUTE_ID,
      loaderData: { ok: true, data: { id: "project_1", name: "Sprout" } },
    },
  ];
  expect(projectNameFromMatches(matches)).toBe("Sprout");
  expect(projectNameFromMatches([{ routeId: PROJECT_ROUTE_ID, loaderData: { ok: false } }])).toBe(
    undefined,
  );
  expect(projectPageTitle("Chats", matches)).toBe("Chats-Sprout");
});

it("resolves a project name by id from the authed project list", () => {
  const matches = [
    {
      routeId: AUTHED_ROUTE_ID,
      loaderData: {
        ok: true,
        data: [
          { id: "project_1", name: "Sprout" },
          { id: "project_2", name: "Mio" },
        ],
      },
    },
  ];
  expect(projectNameById(matches, "project_2")).toBe("Mio");
  expect(projectNameById(matches, "project_missing")).toBe(undefined);
  expect(projectNameById(matches, undefined)).toBe(undefined);
});

it("reads route loader data, search strings, and file display names", () => {
  const matches = [
    {
      routeId: "/_authed/projects/$projectId/files",
      search: { path: "docs/guide.md", empty: "" },
      loaderData: { ok: true, data: "loaded" },
    },
  ];
  expect(
    routeLoaderData<{ ok: boolean; data: string }>(matches, "/_authed/projects/$projectId/files"),
  ).toEqual({ ok: true, data: "loaded" });
  expect(routeSearchString(matches, "/_authed/projects/$projectId/files", "path")).toBe(
    "docs/guide.md",
  );
  expect(routeSearchString(matches, "/_authed/projects/$projectId/files", "empty")).toBe(undefined);
  expect(fileNameFromPath("docs/guide.md")).toBe("guide.md");
  expect(fileNameFromPath("guide.md")).toBe("guide.md");
});
