export type ToolStep = { name: string; arguments: Record<string, unknown> };
export type TurnPlan = {
  isolated?: boolean;
  expectedUserText?: string;
  expectedUserPrefix?: string;
  steps?: ToolStep[];
  reply: string;
  repeat?: boolean;
  queued?: boolean;
  delayMs?: number;
  lease?: { action: string; parameters: Record<string, unknown> };
};
export type FixtureRole =
  | "operator"
  | "nonHolder"
  | "status"
  | "chatOwner"
  | "chatMentioned"
  | "chatUnmentioned";
export const fixtureProvider: string;
export const fixtureModels: Readonly<Record<FixtureRole, string>>;
export function statusTurn(): TurnPlan;
export function leaseTurn(action: string, parameters: Record<string, unknown>): TurnPlan;
export type ProviderRequest = {
  model: string;
  messages: { role: string; content: string }[];
  tools: {
    type: string;
    function: { name: string; description: string; parameters: Record<string, unknown> };
  }[];
};
export function startModelFixture(options: {
  privateDir: string;
  sourceAgentDir?: string;
}): Promise<{
  agentDir: string;
  profileDir: string;
  materializeProvider(targetDir: string): void;
  materializeProfile(targetDir: string): void;
  model(role: FixtureRole): string;
  arm(role: FixtureRole, turn: TurnPlan): void;
  receivedRequests(): ProviderRequest[];
  assertHealthy(): void;
  assertDrained(): void;
  metadata(): {
    mode: string;
    provider: string;
    thinking: string;
    requestCount: number;
    models: { model: string; completedPlans: number; unusedPlans: number; unusedSteps: number }[];
    failed: boolean;
    paidModelCalls: number;
    paidModelCallsBasis: string;
  };
  close(): Promise<void>;
}>;
