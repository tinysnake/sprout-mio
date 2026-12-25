import { cn } from "cn";
import type { AppError } from "../../contracts/result";

export function ChatErrorNotice({
  error,
  testId,
  className,
}: {
  error: AppError;
  testId: string;
  className?: string;
}) {
  return (
    <div
      role="alert"
      data-testid={testId}
      data-error-code={error.code}
      className={cn(
        "rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm text-destructive",
        className,
      )}
    >
      <p>{error.message}</p>
      <p className="mt-1 font-mono text-xs opacity-80">{error.code}</p>
    </div>
  );
}
