import { useState } from "react";
import type { FormEvent } from "react";
import { useRouter } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import type { AgentProfile, ProjectMember } from "../../contracts/agent";
import { ID_PREFIXES, newId } from "../../contracts/ids";
import { toAppError } from "../../contracts/result";
import type { AppError } from "../../contracts/result";
import { createCrewFn, createDirectChatFn } from "../../server/functions/chat";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Icon } from "../ui/icon";
import { ChatErrorNotice } from "./chat-error-notice";

/**
 * 发起 DM：成员集合来自 Project，创建走 createDirectChat 的幂等语义，
 * 已有对话时直接进入既有对话而不是新建一条。
 */
export function DmStarter({
  projectId,
  members,
  profiles,
  heading = true,
  onStarted,
}: {
  projectId: string;
  members: ProjectMember[];
  profiles: AgentProfile[];
  heading?: boolean;
  /** 创建成功、即将导航时调用；嵌套在弹层里时用它关闭弹层。 */
  onStarted?: () => void;
}) {
  const router = useRouter();
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const names = new Map(profiles.map((profile) => [profile.id, profile.name]));

  async function start(agentProfileId: string) {
    if (pending) return;
    setPending(agentProfileId);
    setError(null);
    try {
      const result = await createDirectChatFn({ data: { projectId, agentProfileId } });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      await router.invalidate({ sync: true });
      onStarted?.();
      await router.navigate({
        to: "/projects/$projectId/chats/$chatId",
        params: { projectId, chatId: result.data.chat.id },
      });
    } catch (cause) {
      setError(toAppError(cause, newId(ID_PREFIXES.request)));
    } finally {
      setPending(null);
    }
  }

  return (
    <section className="space-y-3">
      {heading && <h3 className="text-xs font-medium text-muted-foreground">发起新对话</h3>}
      {error && <ChatErrorNotice error={error} testId="dm-start-error" />}
      {members.length === 0 ? (
        <p data-testid="dm-no-members" className="text-xs leading-6 text-muted-foreground">
          这个 Project 还没有 Agent 成员，先到 Members 页添加。
        </p>
      ) : (
        <ul data-testid="dm-member-list" className="divide-y divide-border rounded-lg border">
          {members.map((member) => (
            <li
              key={member.agentProfileId}
              data-testid="dm-member-item"
              data-agent-profile-id={member.agentProfileId}
              className="flex items-center justify-between gap-3 px-3 py-2.5"
            >
              <span data-testid="dm-member-name" className="min-w-0 truncate text-xs font-medium">
                {names.get(member.agentProfileId) ?? member.agentProfileId}
              </span>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="dm-start"
                data-agent-profile-id={member.agentProfileId}
                disabled={pending !== null}
                loading={pending === member.agentProfileId}
                onClick={() => void start(member.agentProfileId)}
              >
                发起对话
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * 新建 Crew：lead 候选只来自本 Project 的 Agent 成员（members），不列全站 Agent。
 * 建群成功后刷新列表再进入新对话，左栏不会停在旧快照上。
 */
export function CrewStarter({
  projectId,
  members,
  profiles,
  heading = true,
  onStarted,
}: {
  projectId: string;
  members: ProjectMember[];
  profiles: AgentProfile[];
  heading?: boolean;
  /** 创建成功、即将导航时调用；嵌套在弹层里时用它关闭弹层。 */
  onStarted?: () => void;
}) {
  const router = useRouter();
  const [title, setTitle] = useState("");
  const [leadProfileId, setLeadProfileId] = useState(members[0]?.agentProfileId ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const names = new Map(profiles.map((profile) => [profile.id, profile.name]));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!leadProfileId || pending) return;
    setPending(true);
    setError(null);
    try {
      const result = await createCrewFn({ data: { projectId, title, leadProfileId } });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      await router.invalidate({ sync: true });
      onStarted?.();
      await router.navigate({
        to: "/projects/$projectId/chats/$chatId",
        params: { projectId, chatId: result.data.id },
      });
    } catch (cause) {
      setError(toAppError(cause, newId(ID_PREFIXES.request)));
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      {heading && <h3 className="text-xs font-medium text-muted-foreground">新建 Crew</h3>}
      {error && <ChatErrorNotice error={error} testId="crew-create-error" />}
      {members.length === 0 ? (
        <p data-testid="crew-no-members" className="text-xs leading-6 text-muted-foreground">
          这个 Project 还没有 Agent 成员，先去 Members 页添加，再来新建 Crew。
        </p>
      ) : (
        <>
          <label className="block space-y-1">
            <span className="text-[10px] text-muted-foreground">Crew 名称</span>
            <input
              data-testid="crew-title-input"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              maxLength={80}
              placeholder="例如：发布值守"
              className="min-h-8.5 w-full rounded-control border border-input bg-background px-2.5 text-xs"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-[10px] text-muted-foreground">Lead</span>
            <select
              data-testid="crew-lead-select"
              value={leadProfileId}
              onChange={(event) => setLeadProfileId(event.target.value)}
              className="min-h-8.5 w-full rounded-control border border-input bg-background px-2.5 text-xs"
            >
              {members.map((member) => (
                <option key={member.agentProfileId} value={member.agentProfileId}>
                  {names.get(member.agentProfileId) ?? member.agentProfileId}
                </option>
              ))}
            </select>
          </label>
          <div className="flex justify-end">
            <Button
              type="submit"
              data-testid="crew-create-submit"
              loading={pending}
              disabled={!title.trim()}
            >
              新建 Crew
            </Button>
          </div>
        </>
      )}
    </form>
  );
}

/**
 * 新建对话入口：两类动作——发起 DM 与新建 Crew。
 * Crew 不再随 Project 出生，lead 只能从本 Project 的 Agent 成员里选。
 */
export function NewChatDialog({
  projectId,
  members,
  profiles,
}: {
  projectId: string;
  members: ProjectMember[];
  profiles: AgentProfile[];
}) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"dm" | "crew">("dm");
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        data-testid="new-chat"
        aria-label="新建 Chat"
        title="新建 Chat"
        className="-mr-px flex w-8.5 shrink-0 items-center justify-center self-stretch rounded-r-control border-l border-border text-foreground hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring max-desktop:min-h-11 max-desktop:min-w-11 max-desktop:self-center"
      >
        <Icon as={Plus} />
      </DialogTrigger>
      <DialogContent data-testid="new-chat-dialog">
        <DialogHeader>
          <DialogTitle>{mode === "dm" ? "发起 DM" : "新建 Crew"}</DialogTitle>
          <DialogDescription>
            {mode === "dm"
              ? "选择一个 Project Agent，已有对话时直接进入既有对话。"
              : "新建一条 Crew 对话，lead 只能从本 Project 的 Agent 成员里选。"}
          </DialogDescription>
        </DialogHeader>
        <div
          role="group"
          aria-label="新建类型"
          className="flex items-stretch gap-0.75 border-b border-border"
        >
          <button
            type="button"
            data-testid="new-dm"
            aria-pressed={mode === "dm"}
            onClick={() => setMode("dm")}
            className={
              mode === "dm"
                ? "border-b-2 border-foreground px-2 py-2 text-[10px] font-semibold text-foreground"
                : "border-b-2 border-transparent px-2 py-2 text-[10px] text-muted-foreground hover:text-foreground"
            }
          >
            发起 DM
          </button>
          <button
            type="button"
            data-testid="new-crew"
            aria-pressed={mode === "crew"}
            onClick={() => setMode("crew")}
            className={
              mode === "crew"
                ? "border-b-2 border-foreground px-2 py-2 text-[10px] font-semibold text-foreground"
                : "border-b-2 border-transparent px-2 py-2 text-[10px] text-muted-foreground hover:text-foreground"
            }
          >
            新建 Crew
          </button>
        </div>
        {mode === "dm" ? (
          <DmStarter
            projectId={projectId}
            members={members}
            profiles={profiles}
            heading={false}
            onStarted={() => setOpen(false)}
          />
        ) : (
          <CrewStarter
            projectId={projectId}
            members={members}
            profiles={profiles}
            heading={false}
            onStarted={() => setOpen(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
