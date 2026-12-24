export class AssistantError extends Error {
  constructor(
    readonly code: "not_found" | "forbidden" | "conflict",
    message = "Assistant 操作不可用",
  ) {
    super(message);
    this.name = "AssistantError";
  }
}
