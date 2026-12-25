import type { RemoteAgentRequest } from "../../src/contracts/remote";
import type { RemoteToolClient } from "../../src/extension/remote-client";

export async function readResponseForProbe(
  remote: RemoteToolClient,
  request: RemoteAgentRequest,
): Promise<unknown> {
  const response = await remote.request(request);
  if (response.outcome === "rejected")
    throw new Error(
      `real HTTP 拒绝（HTTP ${response.status}）：${response.error.code}: ${response.error.message}`,
    );
  if (response.outcome === "unknown") throw new Error(`real HTTP 结果未知：${response.reason}`);
  if (!response.result.ok) throw new Error(`real HTTP 拒绝：${response.result.error.code}`);
  return response.result.data;
}
