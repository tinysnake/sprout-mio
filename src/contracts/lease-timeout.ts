import { z } from "zod";

export const LEASE_TIMEOUT_DEFAULT_MS = 1_800_000;
export const LEASE_ESCALATION_DEFAULT_MS = 7_200_000;
export const LEASE_TIMEOUT_MIN_MS = 1_000;

const leaseTimeoutMsSchema = z
  .number()
  .int()
  .min(LEASE_TIMEOUT_MIN_MS)
  .max(Number.MAX_SAFE_INTEGER);

export const leaseTimeoutsSchema = z.strictObject({
  timeoutMs: leaseTimeoutMsSchema,
  escalationMs: leaseTimeoutMsSchema,
});
export type LeaseTimeouts = z.infer<typeof leaseTimeoutsSchema>;

export const DEFAULT_LEASE_TIMEOUTS = Object.freeze({
  timeoutMs: LEASE_TIMEOUT_DEFAULT_MS,
  escalationMs: LEASE_ESCALATION_DEFAULT_MS,
} satisfies LeaseTimeouts);

export function resolveLeaseTimeouts(value: unknown): LeaseTimeouts {
  const parsed = leaseTimeoutsSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_LEASE_TIMEOUTS;
}

export const LEASE_WAIT_SUGGESTED_MS = 300_000;
export const LEASE_WAIT_MAX_MS = 3_600_000;
export const LEASE_WAIT_MIN_MS = 1_000;

export function clampLeaseWaitMs(requestedMs?: number): number {
  if (requestedMs === undefined || !Number.isFinite(requestedMs)) return LEASE_WAIT_SUGGESTED_MS;
  return Math.min(Math.max(Math.trunc(requestedMs), LEASE_WAIT_MIN_MS), LEASE_WAIT_MAX_MS);
}

export const leaseWaitFailureSchema = z.enum(["timed_out", "identity_busy"]);
export type LeaseWaitFailure = z.infer<typeof leaseWaitFailureSchema>;

export const leaseEscrowTimeoutSchema = z.strictObject({
  deadlineAt: z.iso.datetime(),
  notifiedAt: z.iso.datetime().nullable(),
  escalatedAt: z.iso.datetime().nullable(),
  awaitingHandling: z.boolean(),
  ownerAutoAttemptsPaused: z.boolean(),
});
export type LeaseEscrowTimeout = z.infer<typeof leaseEscrowTimeoutSchema>;
