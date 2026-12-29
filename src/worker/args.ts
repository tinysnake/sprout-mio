export class WorkerArgsError extends Error {
  constructor(message = "Invalid arguments") {
    super(message);
    this.name = "WorkerArgsError";
  }
}

export type WorkerOptionValue = string | string[] | true;

export function parseWorkerOptions(
  args: ReadonlyArray<string>,
  booleanFlags: ReadonlySet<string>,
): Record<string, WorkerOptionValue> {
  const remaining = [...args];
  const options: Record<string, WorkerOptionValue> = {};
  while (remaining.length) {
    const key = remaining.shift()!;
    if (!key.startsWith("--")) throw new WorkerArgsError();
    if (booleanFlags.has(key)) {
      if (key in options) throw new WorkerArgsError();
      options[key] = true;
      continue;
    }
    const value = remaining.shift();
    if (!value || value.startsWith("--")) throw new WorkerArgsError();
    if (key === "--allow-http") {
      const existing = options[key];
      const origins = Array.isArray(existing) ? existing : existing === undefined ? [] : null;
      if (origins === null) throw new WorkerArgsError();
      origins.push(value);
      options[key] = origins;
    } else {
      if (key in options) throw new WorkerArgsError();
      options[key] = value;
    }
  }
  return options;
}
