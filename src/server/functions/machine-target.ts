import { z } from "zod";
import { remoteEnvironmentId } from "../../contracts/environment";

/**
 * Web UI 仍以 Machine 为入口（机器页与路由不改）。在服务端边界把机器租约键
 * 解析成 Phase 1 建立的 remote_machine Environment；领域层只接收 environmentId。
 *
 * The id is deterministic (migration 0071 and runtime agree), so this module stays
 * pure and never pulls the database into a client bundle.
 */
export function fromMachineTarget<T>(schema: z.ZodType<T>) {
  return z.preprocess((raw) => {
    if (raw === null || typeof raw !== "object" || !("machineId" in raw)) return raw;
    const value = raw as { projectId?: unknown; machineId?: unknown };
    if (typeof value.projectId !== "string" || typeof value.machineId !== "string") return raw;
    const { machineId: _machineId, ...rest } = raw as Record<string, unknown>;
    return { ...rest, environmentId: remoteEnvironmentId(value.projectId, value.machineId) };
  }, schema);
}
