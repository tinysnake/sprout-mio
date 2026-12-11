import { randomBytes } from "node:crypto";
import {
  closeSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { environmentRootBase } from "./environment-root";
import { isProcessAlive, LocalProviderError } from "./local-sandbox";

/**
 * Git metadata is shared by a base clone and all of its linked worktrees. Every provider
 * process must take the same file lock before add/repair/status/remove, so two supervisor
 * processes cannot interleave mutations of one bare repository. The lock lives under the
 * Project's managed root because that base clone is per Project.
 */
export function gitBrokerLockPath(projectId: string): string {
  return join(environmentRootBase(), projectId, ".git-broker.lock");
}

type LockRecord = { pid: number; startedAt: number; token: string };

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_STALE_MS = 5 * 60_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readRecord(path: string): LockRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<LockRecord>;
    if (
      typeof parsed.pid !== "number" ||
      typeof parsed.startedAt !== "number" ||
      typeof parsed.token !== "string"
    )
      return null;
    return { pid: parsed.pid, startedAt: parsed.startedAt, token: parsed.token };
  } catch {
    return null;
  }
}

function unlinkIfOwned(path: string, token: string): void {
  const record = readRecord(path);
  if (record && record.token !== token) return;
  try {
    unlinkSync(path);
  } catch {
    // Another process already released or replaced it.
  }
}

export type GitBrokerOptions = {
  timeoutMs?: number;
  staleMs?: number;
  now?: () => number;
};

/**
 * Process-safe, crash-recoverable broker lock. A crashed holder leaves `{pid,startedAt}`;
 * the next caller removes the file only when the pid is gone or the record is older than
 * `staleMs`. The task always releases the lock in `finally`, so a failed git command does
 * not leave the base clone locked.
 */
export function withGitBrokerLock<T>(
  projectId: string,
  task: () => T,
  options: GitBrokerOptions = {},
): T {
  const path = gitBrokerLockPath(projectId);
  mkdirSync(join(environmentRootBase(), projectId), { recursive: true, mode: 0o700 });
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const now = options.now ?? Date.now;
  const token = randomBytes(12).toString("hex");
  const deadline = now() + timeoutMs;
  for (;;) {
    // Write the record to a private temp file, then `link` it into place: readers never see
    // a half-written lock, and link() is atomic on a local filesystem.
    const staged = `${path}.${process.pid}.${token}.tmp`;
    try {
      const fd = openSync(staged, "wx", 0o600);
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: now(), token }));
      } finally {
        closeSync(fd);
      }
      try {
        linkSync(staged, path);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw new LocalProviderError("machine_unavailable", "Git broker 锁不可用");
        }
      }
    } finally {
      try {
        unlinkSync(staged);
      } catch {
        // Already linked or never created.
      }
    }
    {
      const existing = readRecord(path);
      const stale =
        !existing || !isProcessAlive(existing.pid) || now() - existing.startedAt > staleMs;
      if (stale) {
        try {
          unlinkSync(path);
        } catch {
          // Lost the race to clean the stale record; retry the acquire.
        }
        continue;
      }
      if (now() >= deadline) {
        throw new LocalProviderError("conflict", "Git broker 锁等待超时");
      }
      sleepSync(25);
    }
  }
  try {
    return task();
  } finally {
    unlinkIfOwned(path, token);
  }
}
