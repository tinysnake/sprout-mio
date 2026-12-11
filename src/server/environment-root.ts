import { config } from "../lib/config";

/** Managed root for every local-kind environment: localmachine, worktree and container. */
export function environmentRootBase(): string {
  return process.env.SPROUT_ENVIRONMENT_ROOT ?? config.SPROUT_ENVIRONMENT_ROOT;
}
