import { z } from "zod";
import { environmentTargetForMachine } from "../environment-target";

/**
 * Web UI 仍以 Machine 为入口（机器页与路由不改）。在服务端边界把机器租约键
 * 解析成 Phase 1 建立的 remote_machine Environment；领域层只接收 environmentId。
 */
export function fromMachineTarget<T>(schema: z.ZodType<T>) {
  return z.preprocess((raw) => {
    if (raw === null || typeof raw !== "object" || !("machineId" in raw)) return raw;
    const value = raw as { projectId?: unknown; machineId?: unknown };
    if (typeof value.projectId !== "string" || typeof value.machineId !== "string") return raw;
    const target = environmentTargetForMachine(value.projectId, value.machineId);
    if (!target) return raw;
    const { machineId: _machineId, ...rest } = raw as Record<string, unknown>;
    return { ...rest, environmentId: target.environmentId };
  }, schema);
}
