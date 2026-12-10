import type { AppErrorCode } from "../contracts/result";

export class RemoteError extends Error {
  constructor(
    readonly code: AppErrorCode,
    message = code as string,
  ) {
    super(message);
    this.name = "RemoteError";
  }
}
