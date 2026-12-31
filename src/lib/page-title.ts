import { useEffect } from "react";

export const PROJECT_ROUTE_ID = "/_authed/projects/$projectId";
export const AUTHED_ROUTE_ID = "/_authed";

export type HeadMatch = {
  routeId: string;
  loaderData?: unknown;
  search?: unknown;
};

export function pageTitle(...parts: Array<string | null | undefined>): string {
  return parts
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part))
    .join("-");
}

export function headTitle(title: string) {
  return { meta: [{ title }] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function resultData(value: unknown): unknown {
  if (!isRecord(value) || value.ok !== true) return undefined;
  return value.data;
}

function projectName(value: unknown): string | undefined {
  if (!isRecord(value) || typeof value.name !== "string") return undefined;
  const name = value.name.trim();
  return name.length > 0 ? name : undefined;
}

export function projectNameFromMatches(matches: readonly HeadMatch[]): string | undefined {
  const match = matches.find((item) => item.routeId === PROJECT_ROUTE_ID);
  return projectName(resultData(match?.loaderData));
}

export function projectNameById(
  matches: readonly HeadMatch[],
  projectId: string | undefined,
): string | undefined {
  if (!projectId) return undefined;
  const match = matches.find((item) => item.routeId === AUTHED_ROUTE_ID);
  const projects = resultData(match?.loaderData);
  if (!Array.isArray(projects)) return undefined;
  const project = projects.find((item) => isRecord(item) && item.id === projectId);
  return projectName(project);
}

export function projectPageTitle(primary: string, matches: readonly HeadMatch[]): string {
  return pageTitle(primary, projectNameFromMatches(matches));
}

export function routeLoaderData<T>(matches: readonly HeadMatch[], routeId: string): T | undefined {
  return matches.find((item) => item.routeId === routeId)?.loaderData as T | undefined;
}

export function routeSearchString(
  matches: readonly HeadMatch[],
  routeId: string,
  key: string,
): string | undefined {
  const match = matches.find((item) => item.routeId === routeId);
  if (!isRecord(match?.search)) return undefined;
  const value = match.search[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function fileNameFromPath(path: string): string {
  return path.split("/").pop() || path;
}

export function usePageTitle(title: string | undefined): void {
  useEffect(() => {
    if (typeof document === "undefined" || !title) return;
    const previous = document.title;
    document.title = title;
    return () => {
      if (document.title === title) document.title = previous;
    };
  }, [title]);
}
