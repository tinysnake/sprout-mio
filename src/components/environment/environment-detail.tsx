import { useId, useState } from "react";
import type { ProjectEnvironmentView, ReleaseEnvironmentResult } from "../../contracts/environment";
import type { ProjectResult } from "../../contracts/project";
import { ID_PREFIXES, newId } from "../../contracts/ids";
import { toAppError } from "../../contracts/result";
import type { AppError } from "../../contracts/result";
import { Button } from "../ui/button";
import { Select } from "../ui/select";
import { Facts, SettingsSection } from "../project/settings-section";
import { formatMoment } from "../machine/machine-view";
import { ResultError } from "../project/result-error";
import {
  environmentKindLabel,
  LEASE_STATE_LABELS,
  releasePolicyOptions,
  RESOURCE_STATE_LABELS,
} from "./labels";

const PROVIDER_LABELS: Record<string, string> = {
  branch: "分支",
  realRoot: "实际目录",
  baseClone: "base clone",
  dirty: "有未提交改动",
  containerId: "容器 ID",
  volumeName: "卷名",
  image: "镜像",
  uid: "UID",
  gid: "GID",
};

function providerEntries(ref: Record<string, unknown> | null): { label: string; value: string }[] {
  if (!ref) return [];
  return Object.entries(ref).map(([key, value]) => ({
    label: PROVIDER_LABELS[key] ?? key,
    value:
      typeof value === "boolean"
        ? value
          ? "是"
          : "否"
        : typeof value === "string"
          ? value
          : JSON.stringify(value),
  }));
}

export function EnvironmentDetail({
  environment,
  release,
  onReleased,
}: {
  environment: ProjectEnvironmentView;
  release: (policy: string) => Promise<ProjectResult<ReleaseEnvironmentResult>>;
  onReleased: () => void;
}) {
  const [policy, setPolicy] = useState("keep");
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [receipt, setReceipt] = useState<ReleaseEnvironmentResult | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const confirmId = useId();
  const policies = releasePolicyOptions(environment.kind);
  const leaseBlocked =
    environment.lease !== null &&
    (environment.lease.state === "held" || environment.lease.state === "fencing");
  const noResource = environment.resource === null;

  async function submit() {
    if (pending || !confirmed) return;
    setPending(true);
    setError(null);
    setReceipt(null);
    try {
      const result = await release(policy);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setReceipt(result.data);
      onReleased();
    } catch (cause) {
      setError(toAppError(cause, newId(ID_PREFIXES.request)));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="space-y-0">
      <SettingsSection title="环境" testId="environment-facts">
        <Facts
          items={[
            { label: "类型", value: environmentKindLabel(environment.kind) },
            {
              label: "环境 ID",
              value: <span className="font-mono">{environment.environmentId}</span>,
            },
            { label: "Slot", value: environment.slotKey },
            { label: "Host", value: `${environment.hostId} (${environment.hostScope})` },
            {
              label: "说明",
              value: environment.description || <span className="text-muted-foreground">—</span>,
            },
            { label: "加入时间", value: formatMoment(environment.attachedAt) },
          ]}
        />
      </SettingsSection>

      <SettingsSection
        title="租约"
        description="Human 只读租约事实；申请、释放与交接由持有租约的分身发起。"
      >
        {environment.lease ? (
          <Facts
            items={[
              { label: "状态", value: LEASE_STATE_LABELS[environment.lease.state] },
              { label: "Generation", value: String(environment.lease.generation) },
              {
                label: "持有者",
                value: environment.lease.holderInstanceId ?? (
                  <span className="text-muted-foreground">—</span>
                ),
              },
              { label: "持有类型", value: environment.lease.ownerKind ?? "—" },
              { label: "变更时间", value: formatMoment(environment.lease.changedAt) },
            ]}
          />
        ) : (
          <p className="text-xs leading-6 text-muted-foreground">
            还没有租约行；第一次 acquire 时创建。
          </p>
        )}
      </SettingsSection>

      <SettingsSection
        title="资源"
        description="资源是隔离技术的实际产物；acquire 时创建，release 时按策略保留或删除。"
      >
        {environment.resource ? (
          <Facts
            items={[
              { label: "状态", value: RESOURCE_STATE_LABELS[environment.resource.state] },
              { label: "Incarnation", value: String(environment.resource.incarnation) },
              { label: "变更时间", value: formatMoment(environment.resource.changedAt) },
              ...providerEntries(environment.resource.providerRef),
            ]}
          />
        ) : (
          <p className="text-xs leading-6 text-muted-foreground">
            尚未创建资源；下一次 acquire 会创建。
          </p>
        )}
      </SettingsSection>

      {policies.length > 0 && (
        <SettingsSection
          title="释放资源"
          description="只在租约为空闲时可用。释放不会删除 Project、Machine 或 Git 分支。"
          testId="environment-release"
        >
          {leaseBlocked && (
            <p className="mb-3 text-xs leading-6 text-status-warning">
              环境仍持有租约。先让持有者释放租约，再释放资源。
            </p>
          )}
          {noResource && (
            <p className="mb-3 text-xs leading-6 text-muted-foreground">没有可释放的资源。</p>
          )}
          <div className="flex max-w-[40rem] flex-col gap-3">
            <label className="flex flex-col gap-1.5 text-xs font-medium">
              释放策略
              <Select
                value={policy}
                disabled={pending || leaseBlocked || noResource}
                onChange={(event) => setPolicy(event.target.value)}
                data-testid="environment-release-policy"
              >
                {policies.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </Select>
            </label>
            <label className="flex items-start gap-2 text-xs leading-5" htmlFor={confirmId}>
              <input
                id={confirmId}
                type="checkbox"
                className="mt-1 accent-destructive"
                checked={confirmed}
                disabled={pending || leaseBlocked || noResource}
                onChange={(event) => setConfirmed(event.target.checked)}
                data-testid="environment-release-confirm"
              />
              我确认释放后旧资源不能再继续执行。
            </label>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                size="sm"
                variant="outline"
                disabled={pending || leaseBlocked || noResource || !confirmed}
                onClick={() => void submit()}
                data-testid="environment-release-submit"
              >
                {pending ? "正在释放…" : "释放资源"}
              </Button>
              {receipt && (
                <span
                  role="status"
                  className="text-xs text-muted-foreground"
                  data-testid="environment-release-receipt"
                >
                  已按 {receipt.policy} 释放 {receipt.environmentId}
                </span>
              )}
            </div>
            {error && <ResultError error={error} testId="environment-release-error" />}
          </div>
        </SettingsSection>
      )}
    </div>
  );
}
