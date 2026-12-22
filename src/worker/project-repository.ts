import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { RemoteCommand } from "../contracts/remote";

const exec = promisify(execFile);

export async function prepareMachineRepository(
  root: string,
  projectId: string,
  repository: NonNullable<RemoteCommand["repository"]>,
  signal: AbortSignal,
): Promise<string> {
  const { url, branch } = repository;
  const key = createHash("sha256")
    .update(projectId)
    .update("\0")
    .update(url)
    .update("\0")
    .update(branch)
    .digest("hex")
    .slice(0, 24);
  const checkout = join(root, `sprout-project-${key}`);
  const git = (args: string[]) =>
    exec("git", ["-c", "protocol.ext.allow=never", ...args], {
      cwd: root,
      signal,
      timeout: 60000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
  const isReady = async () => {
    const directory = await lstat(checkout).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!directory) return false;
    if (!directory.isDirectory() || !(await lstat(join(checkout, ".git"))).isDirectory()) {
      throw new Error("Project checkout is not a Git directory");
    }
    const { stdout } = await git([
      "-C",
      checkout,
      "config",
      "--local",
      "--get",
      "remote.origin.url",
    ]);
    if (stdout.trim() !== url) throw new Error("Project checkout belongs to a different source");
    return true;
  };
  if (await isReady()) return checkout;
  const staging = await mkdtemp(join(root, ".sprout-clone-"));
  try {
    await git(["clone", "--single-branch", "--branch", branch, "--", url, staging]);
    signal.throwIfAborted();
    try {
      await rename(staging, checkout);
    } catch (error) {
      if (!(await isReady())) throw error;
    }
    return checkout;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
