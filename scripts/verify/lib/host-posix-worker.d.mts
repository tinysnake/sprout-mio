export const HOST_POSIX_WORKER_EXIT: number;
export const HOST_POSIX_WORKER_GATES: readonly string[];
export function hostPosixWorkerUnsupported(gate: string, platform?: NodeJS.Platform): boolean;
export function posixWorkerSkipLines(gate: string, platform?: NodeJS.Platform): string[];
