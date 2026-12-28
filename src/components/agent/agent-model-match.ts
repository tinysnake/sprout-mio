import type { AgentModelOption } from "../../contracts/agent-model";

/**
 * 模型名模糊匹配：先做连续子串匹配，找不到再做有序子序列匹配。
 * 大小写不敏感；空查询匹配全部（返回空高亮数组），空结果返回 null。
 */
export function fuzzyMatchModel(value: string, query: string): number[] | null {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [];
  const haystack = value.toLowerCase();
  const start = haystack.indexOf(needle);
  if (start !== -1) {
    return Array.from({ length: needle.length }, (_, index) => start + index);
  }
  const hits: number[] = [];
  let cursor = -1;
  for (const character of needle) {
    const next = haystack.indexOf(character, cursor + 1);
    if (next === -1) return null;
    hits.push(next);
    cursor = next;
  }
  // 从后往前收紧，让高亮尽量落在靠后的匹配上，和常见的子序列匹配观感一致。
  for (let index = hits.length - 2; index >= 0; index--) {
    const previous = haystack.lastIndexOf(needle[index]!, hits[index + 1]! - 1);
    if (previous !== -1) hits[index] = previous;
  }
  return hits;
}

export type ModelSegment = { text: string; marked: boolean };

export function highlightModelSegments(value: string, hits: readonly number[]): ModelSegment[] {
  if (hits.length === 0) return value === "" ? [] : [{ text: value, marked: false }];
  const segments: ModelSegment[] = [];
  let cursor = 0;
  let index = 0;
  while (index < hits.length) {
    const start = hits[index]!;
    while (hits[index + 1] === hits[index]! + 1) index++;
    const end = hits[index]! + 1;
    if (start > cursor) segments.push({ text: value.slice(cursor, start), marked: false });
    segments.push({ text: value.slice(start, end), marked: true });
    cursor = end;
    index++;
  }
  if (cursor < value.length) segments.push({ text: value.slice(cursor), marked: false });
  return segments;
}

export type MatchedAgentModel = AgentModelOption & { hits: number[] };

export function filterAgentModels(
  models: readonly AgentModelOption[],
  query: string,
): MatchedAgentModel[] {
  return models.flatMap((model) => {
    const hits = fuzzyMatchModel(model.value, query);
    return hits === null ? [] : [{ ...model, hits }];
  });
}
