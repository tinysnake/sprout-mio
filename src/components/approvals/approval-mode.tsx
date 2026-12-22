import * as React from "react";

export type ApprovalListMode = "current" | "history";

export const ApprovalListModeContext = React.createContext<ApprovalListMode>("current");
