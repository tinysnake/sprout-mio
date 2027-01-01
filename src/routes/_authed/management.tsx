import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { cn } from "cn";
import { PageFrame } from "../../components/layout/page-frame";
import { ThemeMenuToggle } from "../../components/layout/theme-toggle";
import { Facts, SettingsSection } from "../../components/project/settings-section";
import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../components/ui/dialog";
import type { UpdateAction, UpdateStatus } from "../../contracts/update";
import { authenticate } from "../../server/session";
import { clearOfflineReads } from "../../lib/pwa";
import { headTitle } from "../../lib/page-title";

type Health = {
  version: string;
  phase: string;
  activeBackgroundTasks: number;
  database: { ok: boolean; migrationApplied: boolean };
};
type Summary = {
  asOf: string;
  migration: { id: number; hash: string; journalTimestamp: number } | null;
  pendingResourceNotices: number;
  mcpFrames: { state: string; count: number; bytes: number }[];
};

type UpdateBanner = {
  state: "available" | "up-to-date" | "staged" | "staging" | "failed" | "check-failed";
  message: string;
};

export const Route = createFileRoute("/_authed/management")({
  head: () => headTitle("Management"),
  component: Management,
});

function Management() {
  const { human } = Route.useRouteContext();
  const router = useRouter();
  const [health, setHealth] = useState<Health | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [update, setUpdate] = useState<UpdateStatus | null>(null);
  const [updated, setUpdated] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [requestId, setRequestId] = useState("");
  const [pending, setPending] = useState(false);
  const [updateAction, setUpdateAction] = useState<UpdateAction | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [restarting, setRestarting] = useState<{
    targetSha: string;
    previousLastAt: number;
  } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let inFlight = false;
    const refresh = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const [response, diagnostics, updateResponse] = await Promise.all([
          fetch("/api/health", { signal: controller.signal }),
          fetch("/api/diagnostics?summary=1", { signal: controller.signal }),
          fetch("/api/update", { signal: controller.signal }).catch(() => null),
        ]);
        const body = await response.json();
        const detail = await diagnostics.json();
        if (!response.ok) throw new Error("服务尚未就绪，请查看诊断日志");
        if (!diagnostics.ok || !detail.ok)
          throw new Error(
            diagnostics.status === 401 ? "登录已失效，请重新登录" : "诊断摘要读取失败",
          );
        setSummary(detail.data);
        setHealth(body);
        setUpdated(new Date(detail.data.asOf).toLocaleString());
        setError(null);
        if (updateResponse?.ok) {
          const updateBody = await updateResponse.json();
          if (updateBody.ok) setUpdate(updateBody.data as UpdateStatus);
        }
      } catch (cause) {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : "读取失败");
      } finally {
        inFlight = false;
      }
    };
    // 诊断摘要只在有人看的时候读：隐藏的标签页回来时会立刻补一次，不会看到陈旧数字。
    const tick = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    tick();
    const timer = setInterval(tick, 15000);
    window.addEventListener("online", tick);
    document.addEventListener("visibilitychange", tick);
    return () => {
      controller.abort();
      clearInterval(timer);
      window.removeEventListener("online", tick);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);

  // 重启期间等实例回来：换到目标提交或记录到失败为止，超时交给错误提示。
  useEffect(() => {
    if (!restarting) return;
    let cancelled = false;
    let attempts = 0;
    const poll = async () => {
      attempts += 1;
      try {
        const response = await fetch("/api/update");
        const body = await response.json();
        if (cancelled || !response.ok || !body.ok) return;
        const next = body.data as UpdateStatus;
        setUpdate(next);
        const done = next.deployedSha === restarting.targetSha;
        const failed =
          next.last?.status === "failed" && next.last.updatedAt > restarting.previousLastAt;
        if (done || failed) {
          setRestarting(null);
          if (failed) setUpdateError(`更新失败：${next.last?.error || "未知原因"}`);
          return;
        }
      } catch {
        // 实例正在停机，下一轮再试。
      }
      if (!cancelled && attempts >= 90) {
        setRestarting(null);
        setUpdateError("重启超时，请查看宿主机服务日志");
      }
    };
    const timer = setInterval(() => void poll(), 2000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [restarting]);

  async function callUpdate(action: UpdateAction): Promise<UpdateStatus | null> {
    if (updateAction) return null;
    setUpdateAction(action);
    setUpdateError(null);
    try {
      const response = await fetch("/api/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const body = await response.json();
      if (!body?.ok) throw new Error(body?.error?.message ?? "更新操作失败");
      setUpdate(body.data as UpdateStatus);
      return body.data as UpdateStatus;
    } catch (cause) {
      setUpdateError(cause instanceof Error ? cause.message : "更新操作失败");
      return null;
    } finally {
      setUpdateAction(null);
    }
  }

  async function confirmActivate() {
    if (updateAction || !update?.stage) return;
    const targetSha = update.stage.sha.slice(0, 8);
    const previousLastAt = update.last?.updatedAt ?? 0;
    const result = await callUpdate("activate");
    if (!result) return;
    setConfirmOpen(false);
    setRestarting({ targetSha, previousLastAt });
  }

  const stage = update?.stage ?? null;
  const deployedSha = update?.deployedSha ?? null;
  const targetSha = stage?.sha.slice(0, 8) ?? update?.mainSha ?? "";
  let banner: UpdateBanner | null = null;
  if (updateError) banner = { state: "failed", message: updateError };
  else if (restarting)
    banner = { state: "staging", message: `正在重启到 ${restarting.targetSha}…` };
  else if (stage?.status === "staging")
    banner = { state: "staging", message: `正在下载新版本 ${stage.sha.slice(0, 8)}…` };
  else if (stage?.status === "staged" && stage.sha.slice(0, 8) !== deployedSha)
    banner = { state: "staged", message: `新版本 ${stage.sha.slice(0, 8)} 已就绪` };
  else if (stage?.status === "failed")
    banner = { state: "failed", message: `下载失败：${stage.error || "请查看部署日志"}` };
  else if (update?.last?.status === "failed")
    banner = {
      state: "failed",
      message: `上次更新到 ${update.last.sha.slice(0, 8)} 失败，已回退到 ${update.last.previousSha}：${update.last.error || "未知原因"}`,
    };
  else if (update?.available && update.updateAvailable)
    banner = {
      state: "available",
      message: `发现新版本 ${update.mainSha}，当前部署 ${update.deployedSha}`,
    };
  else if (update?.available && update.checkError)
    banner = { state: "check-failed", message: `检查更新失败：${update.checkError}` };
  else if (update?.available)
    banner = { state: "up-to-date", message: `已是最新版本 ${update.deployedSha ?? "未知"}` };

  const dotClass =
    banner?.state === "failed" || banner?.state === "check-failed"
      ? "bg-destructive"
      : banner?.state === "staging"
        ? "animate-pulse bg-muted-foreground"
        : "bg-primary";

  async function signOut() {
    if (pending) return;
    if (!navigator.onLine) {
      setError("离线，登出未提交，请联网后重试");
      return;
    }
    setPending(true);
    try {
      const result = await authenticate({ data: { action: "logout" } });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      clearOfflineReads();
      await router.invalidate();
      await router.navigate({ to: "/login", search: { next: "/" } });
    } catch {
      setError("登出结果未知，请刷新确认登录状态");
    } finally {
      setPending(false);
    }
  }
  return (
    <PageFrame title="Management" description="服务、数据与个人偏好" testId="management-page">
      {banner && (
        <div
          data-testid="update-banner"
          data-state={banner.state}
          className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-control border border-border bg-background px-3 py-2.5"
        >
          <p className="flex min-w-0 items-center gap-2 text-xs">
            <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
            <span data-testid="update-message" className="min-w-0 break-words">
              {banner.message}
            </span>
          </p>
          <div className="flex shrink-0 items-center gap-2">
            {(banner.state === "available" ||
              banner.state === "up-to-date" ||
              banner.state === "check-failed") && (
              <Button
                variant="secondary"
                loading={updateAction === "check"}
                disabled={updateAction !== null || restarting !== null}
                onClick={() => void callUpdate("check")}
              >
                检查更新
              </Button>
            )}
            {(banner.state === "available" ||
              (banner.state === "failed" &&
                (stage?.status === "failed" || update?.last?.status === "failed"))) && (
              <Button
                variant="default"
                loading={updateAction === "download"}
                disabled={updateAction !== null || restarting !== null}
                onClick={() => void callUpdate("download")}
              >
                下载新版本
              </Button>
            )}
            {banner.state === "staged" && (
              <Button
                variant="default"
                disabled={updateAction !== null || restarting !== null}
                onClick={() => setConfirmOpen(true)}
              >
                立即更新
              </Button>
            )}
            {banner.state === "failed" &&
              stage?.status !== "failed" &&
              update?.last?.status !== "failed" && (
                <Button
                  variant="secondary"
                  loading={updateAction === "check"}
                  disabled={updateAction !== null || restarting !== null}
                  onClick={() => void callUpdate("check")}
                >
                  重试
                </Button>
              )}
          </div>
        </div>
      )}
      {error && !restarting && (
        <p role="alert" className="mb-6 text-sm text-destructive">
          {error}
          {updated ? ` · 最后更新 ${updated}` : ""}
        </p>
      )}
      <SettingsSection
        title="服务与数据"
        description="当前部署、后台任务与交付队列的实时摘要。"
        testId="management-service"
      >
        <Facts
          items={[
            {
              label: "服务版本",
              testId: "service-version",
              value: health?.version ?? "读取中…",
            },
            ...(update?.available
              ? [
                  {
                    label: "当前部署",
                    testId: "deployed-sha",
                    value: (
                      <>
                        {update.deployedSha ?? "未知"}
                        {update.checkedAt
                          ? ` · 最近检查 ${new Date(update.checkedAt).toLocaleString()}`
                          : " · 尚未检查"}
                        {update.checkError ? ` · 检查失败：${update.checkError}` : ""}
                      </>
                    ),
                  },
                ]
              : []),
            { label: "服务状态", value: health?.phase ?? "尚未读取" },
            {
              label: "数据库迁移",
              testId: "migration-version",
              value: (
                <>
                  {health ? (health.database.migrationApplied ? "已应用" : "未应用") : "尚未读取"}
                  {summary?.migration
                    ? ` · 记录 #${summary.migration.id} · ${summary.migration.hash.slice(0, 16)}`
                    : ""}
                </>
              ),
            },
            {
              label: "后台任务",
              testId: "background-tasks",
              value: health?.activeBackgroundTasks ?? "尚未读取",
            },
            {
              label: "交付队列",
              testId: "event-backlog",
              value: summary ? `${summary.pendingResourceNotices} 个资源事件` : "尚未读取",
            },
            {
              label: "MCP 队列水位",
              testId: "queue-watermark",
              value: summary
                ? ["queued", "sent", "unknown"]
                    .map((state) => {
                      const row = summary.mcpFrames.find((row) => row.state === state);
                      return `${state} ${row?.count ?? 0} 帧 / ${row?.bytes ?? 0} B`;
                    })
                    .join(" · ")
                : "尚未读取",
            },
          ]}
        />
        <p className="mt-4 max-w-[45rem] text-xs leading-6 text-muted-foreground">
          队列摘要仅含当前账号 Project 的资源通知与 MCP 帧；sent 等待确认，unknown
          表示交付结果未知。
        </p>
        {updated && <p className="mt-1 text-xs text-muted-foreground">最后更新 {updated}</p>}
      </SettingsSection>
      <SettingsSection title="备份与恢复" testId="management-backup">
        <div id="backup-restore" className="max-w-[45rem] space-y-2 text-sm">
          <p>
            由服务部署者在宿主机操作。先停止服务与写入，备份 DATABASE_URL 指向的 SQLite 数据库（默认
            data/sprout.sqlite）及相关数据目录，保留配置与密钥。恢复前另存当前数据，恢复备份后启动服务并检查迁移、登录与对象详情。
          </p>
          <p className="text-muted-foreground">
            此页面提供操作说明；备份文件与恢复操作在服务宿主机上完成。
          </p>
          <a href="/api/health" target="_blank" rel="noreferrer" className="text-primary underline">
            查看服务与迁移检查
          </a>
        </div>
      </SettingsSection>
      <SettingsSection title="日志与诊断" testId="management-diagnostics">
        <div className="max-w-[40rem] space-y-3 text-sm">
          <p>
            服务日志输出到宿主进程的标准输出与标准错误，由部署者的进程管理器收集。诊断事件保存在应用数据库，可用错误提示中的
            requestId 查询。
          </p>
          <form
            action="/api/diagnostics"
            target="_blank"
            className="flex flex-wrap items-end gap-2"
          >
            <label className="min-w-0 flex-1">
              requestId
              <input
                name="requestId"
                required
                value={requestId}
                onChange={(event) => setRequestId(event.target.value)}
                className="mt-1 block w-full rounded-control border border-input bg-background px-3 py-2"
              />
            </label>
            <Button type="submit" variant="outline">
              打开诊断事件
            </Button>
          </form>
        </div>
      </SettingsSection>
      <SettingsSection title="账号与外观" testId="management-account">
        <div className="space-y-3">
          <p className="break-all text-sm">
            {human?.name} · {human?.email}
          </p>
          <ThemeMenuToggle />
          <Button variant="outline" disabled={pending} onClick={() => void signOut()}>
            {pending ? "登出中…" : "登出"}
          </Button>
        </div>
      </SettingsSection>
      <Dialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (updateAction !== "activate") setConfirmOpen(open);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>立即更新到 {targetSha}？</DialogTitle>
            <DialogDescription>实例会关闭并重启，页面在重启后自动刷新。</DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-xs leading-6">
            {update && update.runningRuns.length > 0 ? (
              <>
                <p>
                  当前有 {update.runningRuns.length} 个正在运行的
                  run，重启时会被中断，重启后不会自动继续，需要重新发送。
                </p>
                <ul className="max-h-40 list-disc space-y-1 overflow-y-auto pl-4">
                  {update.runningRuns.map((run) => (
                    <li key={run.id}>{run.title}</li>
                  ))}
                </ul>
              </>
            ) : (
              <p>当前没有正在运行的 run。</p>
            )}
            <p className="text-muted-foreground">
              更新失败会自动回退到 {deployedSha ?? "当前版本"}，并保留数据备份。
            </p>
          </div>
          <DialogFooter>
            <Button
              variant="secondary"
              disabled={updateAction === "activate"}
              onClick={() => setConfirmOpen(false)}
            >
              取消
            </Button>
            <Button
              variant="destructive"
              loading={updateAction === "activate"}
              onClick={() => void confirmActivate()}
            >
              确认更新
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageFrame>
  );
}
