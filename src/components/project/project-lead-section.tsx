import { useState } from "react";
import { newId } from "../../contracts/ids";
import { ID_PREFIXES } from "../../contracts/ids";
import { toAppError } from "../../contracts/result";
import type { AppError } from "../../contracts/result";
import type { AgentProfile, AgentResult, ProjectMember } from "../../contracts/agent";
import { setProjectLeadFn } from "../../server/functions/project";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { ResultError } from "./result-error";
import { SettingsSection } from "./settings-section";

function profileMeta(profile: AgentProfile): string {
  return [profile.jobTitle, profile.model].filter(Boolean).join(" · ") || "工作 Agent";
}

/**
 * Project Lead 的任命展示：首位普通 Agent 由领域规则自动任命，这里只在已有 Lead 时
 * 提供 B 方案的换任弹窗；没有合格成员时只显示等待事实，不提供选择器。
 */
export function ProjectLeadSection({
  projectId,
  leadProfileId,
  profiles,
  members,
  onChanged,
}: {
  projectId: string;
  leadProfileId: string | null;
  profiles: AgentResult<AgentProfile[]>;
  members: AgentResult<ProjectMember[]>;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string>(leadProfileId ?? "");
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState<AppError | null>(null);

  if (!profiles.ok)
    return (
      <div className="border-t border-border py-6">
        <ResultError error={profiles.error} testId="project-lead-profiles-error" />
      </div>
    );
  if (!members.ok)
    return (
      <div className="border-t border-border py-6">
        <ResultError error={members.error} testId="project-lead-members-error" />
      </div>
    );

  const byId = new Map(profiles.data.map((profile) => [profile.id, profile]));
  const eligible = members.data
    .map((member) => byId.get(member.agentProfileId))
    .filter((profile): profile is AgentProfile => profile?.purpose === "worker");
  const current = leadProfileId ? byId.get(leadProfileId) : undefined;
  const changed = draft !== "" && draft !== leadProfileId;

  function openDialog() {
    setDraft(leadProfileId ?? eligible[0]?.id ?? "");
    setError(null);
    setFeedback("");
    setOpen(true);
  }

  async function confirm() {
    if (!changed || pending) return;
    setPending(true);
    setError(null);
    setFeedback("");
    try {
      const result = await setProjectLeadFn({
        data: { projectId, leadProfileId: draft },
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      const next = byId.get(draft);
      setOpen(false);
      setFeedback(`已换任 ${next?.name ?? "新负责人"} 为 Project Lead。`);
      onChanged();
    } catch (cause) {
      setError(toAppError(cause, newId(ID_PREFIXES.request)));
    } finally {
      setPending(false);
    }
  }

  return (
    <SettingsSection
      testId="project-lead-section"
      title="Project Lead"
      description="负责项目级协调与系统事件。"
    >
      {leadProfileId === null ? (
        <>
          <p data-testid="project-lead-waiting" className="text-sm font-medium">
            等待首位 Agent
          </p>
          <p className="mt-2 text-xs leading-6 text-muted-foreground">
            首位加入项目的普通 Agent 将自动担任 Project Lead。
          </p>
        </>
      ) : (
        <>
          <div data-testid="project-lead-value" className="flex flex-wrap items-baseline gap-2">
            <strong className="text-sm font-medium">{current?.name ?? "Agent"}</strong>
            {current && (
              <span className="text-xs text-muted-foreground">{profileMeta(current)}</span>
            )}
          </div>
          <div className="mt-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="project-lead-reassign-open"
              onClick={openDialog}
              disabled={eligible.length === 0}
            >
              换任
            </Button>
          </div>
        </>
      )}
      {feedback && (
        <p
          role="status"
          data-testid="project-lead-feedback"
          className="mt-3 text-xs text-muted-foreground"
        >
          {feedback}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 text-xs text-destructive">
          {error.message}
        </p>
      )}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!pending) setOpen(next);
        }}
      >
        <DialogContent data-testid="project-lead-dialog">
          <DialogHeader>
            <DialogTitle>换任 Project Lead</DialogTitle>
            <DialogDescription>选择本项目的普通 Agent 成员担任新负责人。</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <label htmlFor="project-lead-select" className="block text-xs text-muted-foreground">
              负责人
            </label>
            <select
              id="project-lead-select"
              data-testid="project-lead-select"
              className="min-h-9.5 w-full rounded-control border border-input bg-background px-2.75 py-2 text-[13px] text-foreground"
              value={draft}
              disabled={pending}
              onChange={(event) => setDraft(event.target.value)}
            >
              {eligible.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.name} · {profileMeta(profile)}
                </option>
              ))}
            </select>
            {changed && (
              <p
                data-testid="project-lead-impact"
                className="text-xs leading-6 text-muted-foreground"
              >
                系统事件入口与未接手的投递会移到新负责人。已开始的 run 由原执行者继续。
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="default"
              data-testid="project-lead-confirm"
              disabled={!changed || pending}
              onClick={() => void confirm()}
            >
              确认换任
            </Button>
            <Button
              type="button"
              variant="secondary"
              data-testid="project-lead-cancel"
              disabled={pending}
              onClick={() => setOpen(false)}
            >
              取消
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsSection>
  );
}
