import type { ReactNode } from "react";
import { Lock } from "lucide-react";
import type { ProjectMcpServer } from "../../contracts/project-mcp";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";

function SecretValue() {
  return (
    <span
      className="inline-flex items-center gap-1 font-mono text-[11px] text-muted-foreground"
      title="敏感值已隐藏"
    >
      <Icon as={Lock} size={11} />
      <span aria-hidden="true">••••••••</span>
      <span className="sr-only">敏感值已隐藏</span>
    </span>
  );
}

function FieldRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-[11px] text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}

function CodeValue({ value }: { value: string }) {
  return (
    <code className="rounded-sm bg-code-background px-1 py-0.5 font-mono text-[11px] leading-5 break-all whitespace-pre-wrap">
      {value}
    </code>
  );
}

function SecretKeyList({
  items,
  emptyLabel,
}: {
  items: { key: string; secret: true }[];
  emptyLabel?: string;
}) {
  if (items.length === 0 && !emptyLabel) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1.5">
      {items.map((item) => (
        <span key={item.key} className="inline-flex max-w-full items-center gap-1.5">
          <CodeValue value={item.key} />
          <SecretValue />
        </span>
      ))}
      {items.length === 0 && emptyLabel}
    </span>
  );
}

export function ProjectMcpCard({
  server,
  preview = false,
  editableName,
  toggling = false,
  onToggle,
  onDelete,
}: {
  server: ProjectMcpServer;
  preview?: boolean;
  editableName?: {
    value: string;
    onChange: (value: string) => void;
    error?: string;
    hint?: string;
  };
  toggling?: boolean;
  onToggle?: (enabled: boolean) => void;
  onDelete?: () => void;
}) {
  const oauth = server.oauth;
  const oauthItems: string[] = [];
  if (oauth?.clientId) oauthItems.push(`clientId: ${oauth.clientId}`);
  if (oauth?.callbackPort) oauthItems.push(`callbackPort: ${oauth.callbackPort}`);
  if (oauth?.clientRegistration) oauthItems.push(`registration: ${oauth.clientRegistration}`);

  return (
    <article
      data-testid={
        preview
          ? `project-mcp-preview-card-${server.name || "single"}`
          : `project-mcp-card-${server.name}`
      }
      data-server={server.name}
      className={`min-w-0 rounded-container border border-border bg-card p-3.5 text-card-foreground ${
        server.enabled ? "" : "opacity-80"
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          {editableName ? (
            <div className="min-w-0">
              <Input
                value={editableName.value}
                onChange={(event) => editableName.onChange(event.target.value)}
                placeholder="MCP 名称"
                aria-label="MCP 名称"
                aria-invalid={editableName.error ? true : undefined}
                data-testid="project-mcp-name-input"
                className="min-h-7 rounded-control px-2 py-1 font-mono text-xs"
                autoComplete="off"
                spellCheck={false}
              />
              {editableName.error ? (
                <p
                  role="alert"
                  data-testid="project-mcp-name-error"
                  className="mt-1 text-[11px] leading-5 text-destructive"
                >
                  {editableName.error}
                </p>
              ) : editableName.hint ? (
                <p className="mt-1 text-[11px] leading-5 text-muted-foreground">
                  {editableName.hint}
                </p>
              ) : null}
            </div>
          ) : (
            <h3 className="font-mono text-xs font-semibold break-all">{server.name}</h3>
          )}
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <span className="inline-flex min-h-5 items-center rounded-full border border-border bg-background px-1.5 font-mono text-[10px] leading-none text-muted-foreground">
              {server.transport === "stdio" ? "stdio" : "HTTP"}
            </span>
            {!server.enabled && (
              <span className="inline-flex min-h-5 items-center rounded-full border border-status-warning/40 bg-status-warning/10 px-1.5 text-[10.5px] leading-none text-status-warning">
                已停用
              </span>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {onToggle && (
            <Switch
              checked={server.enabled}
              disabled={toggling}
              onCheckedChange={(checked) => onToggle(checked)}
              aria-label={server.enabled ? `停用 ${server.name}` : `启用 ${server.name}`}
              data-testid={`project-mcp-toggle-${server.name}`}
            />
          )}
          {onDelete && (
            <Button
              type="button"
              variant="destructive"
              size="xs"
              onClick={onDelete}
              data-testid={`project-mcp-delete-${server.name}`}
            >
              删除
            </Button>
          )}
        </div>
      </div>

      {server.description && (
        <p className="mt-1.5 text-[11.5px] leading-5 text-muted-foreground">{server.description}</p>
      )}

      <dl className="mt-2.5 grid grid-cols-[3.75rem_minmax(0,1fr)] gap-x-2.5 gap-y-1 text-xs leading-5">
        {server.transport === "stdio" ? (
          <>
            {server.command !== undefined && (
              <FieldRow label="命令">
                <CodeValue value={server.command} />
              </FieldRow>
            )}
            {server.args && server.args.length > 0 && (
              <FieldRow label="参数">
                <span className="inline-flex flex-wrap items-center gap-1">
                  <CodeValue value={server.args.join(" ")} />
                  {server.argsMasked && <SecretValue />}
                </span>
              </FieldRow>
            )}
            {server.env && server.env.length > 0 && (
              <FieldRow label="环境变量">
                <SecretKeyList items={server.env} />
              </FieldRow>
            )}
            {server.cwd && (
              <FieldRow label="工作目录">
                <CodeValue value={server.cwd} />
              </FieldRow>
            )}
          </>
        ) : (
          <>
            {server.url !== undefined && (
              <FieldRow label="地址">
                <span className="inline-flex flex-wrap items-center gap-1">
                  <CodeValue value={server.url} />
                  {server.urlSecret && <SecretValue />}
                </span>
              </FieldRow>
            )}
            {server.headers && server.headers.length > 0 && (
              <FieldRow label="请求头">
                <SecretKeyList items={server.headers} />
              </FieldRow>
            )}
            {oauth && (
              <FieldRow label="OAuth">
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  {oauthItems.length > 0 ? (
                    oauthItems.map((item) => <CodeValue key={item} value={item} />)
                  ) : (
                    <span className="text-muted-foreground">已配置</span>
                  )}
                  {oauth.hasClientSecret && <SecretValue />}
                </span>
              </FieldRow>
            )}
            {server.authProvider && (
              <FieldRow label="认证">
                <CodeValue value={server.authProvider} />
              </FieldRow>
            )}
          </>
        )}
      </dl>
    </article>
  );
}
