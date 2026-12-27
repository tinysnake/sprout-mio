import { KeyRound, ShieldCheck, Sprout } from "lucide-react";
import type { FormEvent, ReactNode } from "react";
import type { AppError } from "../../contracts/result";
import { ThemeToggle } from "../layout/theme-toggle";
import { ResultError } from "../project/result-error";
import { Button } from "../ui/button";
import { Field } from "../ui/field";
import { Icon } from "../ui/icon";
import { Input } from "../ui/input";

export type AdminSetupValues = {
  name: string;
  email: string;
  password: string;
  confirmPassword: string;
};

export type AdminResetValues = {
  password: string;
  confirmPassword: string;
};

type FieldErrors = Record<string, string>;

function formValues(form: FormData): Record<string, string> {
  return Object.fromEntries(
    [...form.entries()].map(([key, value]) => [key, typeof value === "string" ? value : ""]),
  );
}

function AuthShell({
  testId,
  titleTestId,
  title,
  lead,
  icon,
  children,
}: {
  testId: string;
  titleTestId: string;
  title: string;
  lead: string;
  icon: typeof ShieldCheck;
  children: ReactNode;
}) {
  return (
    <div data-testid={testId} className="flex min-h-dvh flex-col bg-background text-foreground">
      <main className="grid flex-1 place-items-center px-5 py-12 max-desktop:py-6">
        <div className="w-full max-w-125">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-2.5 text-sm font-semibold tracking-[-0.02em]">
              <Icon as={Sprout} size={20} />
              Sprout Mio
            </span>
            <ThemeToggle />
          </div>
          <div className="mt-7 flex items-center gap-3">
            <span className="grid size-8 shrink-0 place-items-center rounded-container border border-border bg-secondary text-muted-foreground">
              <Icon as={icon} size={18} />
            </span>
            <h1
              data-testid={titleTestId}
              className="text-[1.625rem] leading-9 font-semibold tracking-[-0.03em]"
            >
              {title}
            </h1>
          </div>
          <p className="mt-2 text-xs leading-6 text-muted-foreground">{lead}</p>
          {children}
        </div>
      </main>
      <footer className="pb-5 text-center text-xs text-muted-foreground">
        Sprout Mio · 人类与 Agent 的协作工作台
      </footer>
    </div>
  );
}

function fieldError(fieldErrors: FieldErrors | undefined, name: string): string | undefined {
  return fieldErrors?.[name];
}

export function AdminSetupView({
  pending,
  error,
  fieldErrors,
  onSubmit,
}: {
  pending: boolean;
  error: AppError | null;
  fieldErrors?: FieldErrors;
  onSubmit: (values: AdminSetupValues) => void;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const values = formValues(new FormData(event.currentTarget));
    onSubmit({
      name: values.name ?? "",
      email: values.email ?? "",
      password: values.password ?? "",
      confirmPassword: values.confirmPassword ?? "",
    });
  }

  const hasFieldErrors = Boolean(fieldErrors && Object.keys(fieldErrors).length > 0);
  return (
    <AuthShell
      testId="setup-screen"
      titleTestId="setup-title"
      title="初始化管理员账号"
      lead="这是这台 Sprout 的第一个账号。创建后，初始化入口会关闭。"
      icon={ShieldCheck}
    >
      <form onSubmit={submit} aria-busy={pending} className="mt-7" noValidate>
        <div className="grid gap-3.5 desktop:grid-cols-2">
          <Field label="姓名" htmlFor="name" error={fieldError(fieldErrors, "name")}>
            <Input
              id="name"
              name="name"
              autoComplete="name"
              required
              maxLength={80}
              placeholder="你的名字"
              disabled={pending}
            />
          </Field>
          <Field label="邮箱" htmlFor="email" error={fieldError(fieldErrors, "email")}>
            <Input
              id="email"
              name="email"
              type="email"
              autoComplete="email"
              required
              maxLength={254}
              placeholder="你的邮箱地址"
              disabled={pending}
            />
          </Field>
          <Field
            label="密码"
            htmlFor="password"
            hint="至少 8 位"
            error={fieldError(fieldErrors, "password")}
          >
            <Input
              id="password"
              name="password"
              type="password"
              autoComplete="new-password"
              required
              minLength={8}
              maxLength={128}
              placeholder="设置管理员密码"
              disabled={pending}
            />
          </Field>
          <Field
            label="确认密码"
            htmlFor="confirmPassword"
            error={fieldError(fieldErrors, "confirmPassword")}
          >
            <Input
              id="confirmPassword"
              name="confirmPassword"
              type="password"
              autoComplete="new-password"
              required
              minLength={8}
              maxLength={128}
              placeholder="再次输入密码"
              disabled={pending}
            />
          </Field>
        </div>

        {error && !hasFieldErrors && (
          <div className="mt-5">
            <ResultError error={error} testId="setup-error" />
          </div>
        )}

        <Button
          type="submit"
          size="lg"
          loading={pending}
          data-testid="setup-submit"
          className="mt-6 w-full"
        >
          {pending ? "正在创建…" : "创建管理员并进入"}
        </Button>
      </form>
    </AuthShell>
  );
}

export function AdminResetView({
  pending,
  error,
  fieldErrors,
  tokenMissing = false,
  onSubmit,
}: {
  pending: boolean;
  error: AppError | null;
  fieldErrors?: FieldErrors;
  tokenMissing?: boolean;
  onSubmit: (values: AdminResetValues) => void;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || tokenMissing) return;
    const values = formValues(new FormData(event.currentTarget));
    onSubmit({
      password: values.password ?? "",
      confirmPassword: values.confirmPassword ?? "",
    });
  }

  const hasFieldErrors = Boolean(fieldErrors && Object.keys(fieldErrors).length > 0);
  return (
    <AuthShell
      testId="reset-screen"
      titleTestId="reset-title"
      title="重置管理员密码"
      lead="设置新密码后，所有已登录的会话会退出。"
      icon={KeyRound}
    >
      <form onSubmit={submit} aria-busy={pending} className="mt-7" noValidate>
        <div className="grid gap-3.5 desktop:grid-cols-2">
          <Field
            label="新密码"
            htmlFor="password"
            hint="至少 8 位"
            error={fieldError(fieldErrors, "password")}
          >
            <Input
              id="password"
              name="password"
              type="password"
              autoComplete="new-password"
              required
              minLength={8}
              maxLength={128}
              placeholder="设置新密码"
              disabled={pending || tokenMissing}
            />
          </Field>
          <Field
            label="确认新密码"
            htmlFor="confirmPassword"
            error={fieldError(fieldErrors, "confirmPassword")}
          >
            <Input
              id="confirmPassword"
              name="confirmPassword"
              type="password"
              autoComplete="new-password"
              required
              minLength={8}
              maxLength={128}
              placeholder="再次输入新密码"
              disabled={pending || tokenMissing}
            />
          </Field>
        </div>

        {(tokenMissing || (error && !hasFieldErrors)) && (
          <div className="mt-5">
            {tokenMissing ? (
              <p
                role="alert"
                data-testid="reset-error"
                className="rounded-control border border-destructive/40 bg-destructive-soft px-3 py-2.5 text-xs leading-5 text-destructive"
              >
                链接无效或已过期
              </p>
            ) : (
              <ResultError error={error!} testId="reset-error" />
            )}
          </div>
        )}

        <Button
          type="submit"
          size="lg"
          loading={pending}
          disabled={tokenMissing}
          data-testid="reset-submit"
          className="mt-6 w-full"
        >
          {pending ? "正在更新…" : "更新密码"}
        </Button>
      </form>
    </AuthShell>
  );
}
