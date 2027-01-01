/** Management 页更新栏目的对外状态。字段都来自运行根目录下的状态文件与 git。 */

export const UPDATE_STAGE_STATUSES = ["staging", "staged", "failed"] as const;
export type UpdateStageStatus = (typeof UPDATE_STAGE_STATUSES)[number];

export type UpdateStageState = {
  status: UpdateStageStatus;
  sha: string;
  error: string;
  updatedAt: number;
  log: string;
};

export type UpdateLastState = {
  status: "done" | "failed";
  sha: string;
  previousSha: string;
  error: string;
  updatedAt: number;
  backup: string;
};

export type RunningRunSummary = {
  id: string;
  title: string;
  agent: string;
};

export type UpdateStatus = {
  /** 是否运行在部署实例里。开发进程没有运行根目录，返回 false。 */
  available: boolean;
  reason: string | null;
  instance: string | null;
  /** 当前服务的代码提交，短 sha；读不到时为 null。 */
  deployedSha: string | null;
  /** 远端主干最新提交，短 sha。 */
  mainSha: string | null;
  updateAvailable: boolean;
  checkedAt: number | null;
  checkError: string | null;
  stage: UpdateStageState | null;
  last: UpdateLastState | null;
  runningRuns: RunningRunSummary[];
};

export type UpdateAction = "check" | "download" | "activate";
