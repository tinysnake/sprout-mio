/** 空查询匹配全部；否则查询字符按顺序出现在目标文本中即匹配。 */
export function fuzzySubsequenceMatch(query: string, value: string): boolean {
  const needle = Array.from(query.trim().toLocaleLowerCase().replace(/\s+/g, ""));
  if (needle.length === 0) return true;
  const haystack = value.toLocaleLowerCase();
  let cursor = 0;
  for (const char of haystack) {
    if (char === needle[cursor]) cursor += 1;
    if (cursor === needle.length) return true;
  }
  return false;
}
