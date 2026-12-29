import { Clock, Effect } from "effect";

export const browserNowMillis = (): number => Effect.runSync(Clock.currentTimeMillis);

export const browserNowIso = (): string => new Date(browserNowMillis()).toISOString();
