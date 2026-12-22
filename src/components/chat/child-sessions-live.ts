import { createContext } from "react";
import type { AppResult } from "../../contracts/result";
import type { ChildSessionsRail } from "../../contracts/child-sessions";

export type ChildSessionsFacts = { chatId: string; result: AppResult<ChildSessionsRail> };
export const ChildSessionsFactsContext = createContext<
  ((facts: ChildSessionsFacts) => void) | null
>(null);
