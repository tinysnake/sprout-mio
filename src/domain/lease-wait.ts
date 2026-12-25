import { clampLeaseWaitMs, type LeaseWaitFailure } from "../contracts/lease-timeout";

/** 判定等待要看到的最小租约事实；直接用 `LeaseView` 契约即可满足。 */
export type LeaseWaitView = {
  readonly state: "free" | "held" | "fencing";
  readonly holderInstanceId: string | null;
  /** Crew owner 的持有点：该字段存在时，即使没有 instance holder 也视为被占用。 */
  readonly holderCrewChatId?: string | null;
  readonly escrow: {
    readonly escrowId: string;
    readonly state: string;
    readonly targetAgentProfileId: string | null;
    readonly escrowedByInstanceId: string;
  } | null;
};

export type LeaseWaitTarget =
  | {
      readonly kind: "wait";
      /** 租约仍被其他分身持有。 */
      readonly reason: "held_by_other";
      readonly holderInstanceId: string;
    }
  | {
      readonly kind: "wait";
      /** 由 Crew 资源协调器持有，等待其排空释放。 */
      readonly reason: "held_by_crew";
      readonly crewChatId: string;
    }
  | {
      readonly kind: "wait";
      /** 仍挂在挂靠中，且有可定位对象（挂靠本身或它的目标）。 */
      readonly reason: "escrowed";
      readonly escrowId: string;
    }
  | { readonly kind: "no_target"; readonly reason: "free" | "already_held" };

export function leaseWaitTarget(view: LeaseWaitView, requesterInstanceId: string): LeaseWaitTarget {
  if (view.holderInstanceId === requesterInstanceId)
    return { kind: "no_target", reason: "already_held" };
  if (view.escrow) return { kind: "wait", reason: "escrowed", escrowId: view.escrow.escrowId };
  if (view.state !== "free" && view.holderCrewChatId)
    return { kind: "wait", reason: "held_by_crew", crewChatId: view.holderCrewChatId };
  if (view.state !== "free" && view.holderInstanceId !== null)
    return { kind: "wait", reason: "held_by_other", holderInstanceId: view.holderInstanceId };
  return { kind: "no_target", reason: "free" };
}

export type LeaseWaitResult<View extends LeaseWaitView> =
  | { readonly ok: true; readonly lease: View }
  | { readonly ok: false; readonly reason: LeaseWaitFailure };

export type LeaseWaitDeps<View extends LeaseWaitView> = {
  /** 只读租约视图。实现里不做任何写入。允许异步实现（工具链上是 `lease_get` 请求）。 */
  readonly readLease: () => View | Promise<View>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => Date;
};

const waitingIdentities = new Set<string>();

export function leaseWaitBusy(instanceId: string): boolean {
  return waitingIdentities.has(instanceId);
}

export const DEFAULT_LEASE_WAIT_POLL_MS = 1_000;

export async function waitForLease<View extends LeaseWaitView>(input: {
  readonly requesterInstanceId: string;
  readonly requestedMs?: number;
  readonly pollMs?: number;
  readonly deps: LeaseWaitDeps<View>;
}): Promise<LeaseWaitResult<View>> {
  const { deps } = input;
  if (waitingIdentities.has(input.requesterInstanceId))
    return { ok: false, reason: "identity_busy" };
  waitingIdentities.add(input.requesterInstanceId);
  try {
    const budgetMs = clampLeaseWaitMs(input.requestedMs);
    const pollMs = Math.max(1, input.pollMs ?? DEFAULT_LEASE_WAIT_POLL_MS);
    const deadline = deps.now().getTime() + budgetMs;
    for (;;) {
      const lease = await deps.readLease();
      const target = leaseWaitTarget(lease, input.requesterInstanceId);
      if (target.kind === "no_target") return { ok: true, lease };
      const remaining = deadline - deps.now().getTime();
      if (remaining <= 0) return { ok: false, reason: "timed_out" };
      await deps.sleep(Math.min(pollMs, remaining));
    }
  } finally {
    waitingIdentities.delete(input.requesterInstanceId);
  }
}
