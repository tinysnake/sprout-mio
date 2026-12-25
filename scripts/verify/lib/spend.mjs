export function spendEntry(report, head) {
  return {
    at: report.finishedAt,
    head,
    target: report.target,
    selection: report.selection,
    durationMs: report.durationMs,
    count: report.count,
    failed: report.failed,
    skipped: report.skipped ?? 0,
    gates: report.outcomes.map((outcome) => ({
      id: outcome.id,
      status: outcome.status,
      durationMs: Math.round(outcome.durationMs),
    })),
  };
}

export function parseLedger(text) {
  const entries = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      continue;
    }
  }
  return entries;
}

export function greenFullRunOn(text, head) {
  if (!head) return null;
  for (const entry of parseLedger(text).reverse())
    if (
      entry.head === head &&
      entry.target === "all" &&
      entry.failed === 0 &&
      (entry.skipped ?? 0) === 0 &&
      entry.count > 0
    )
      return entry;
  return null;
}
