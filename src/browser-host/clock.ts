import { Clock, Effect } from "effect";

/** Sprout's shared wall clock, used by the standalone browser host process. */
export const browserNowMillis = (): number => Effect.runSync(Clock.currentTimeMillis);

export const browserNowIso = (): string => new Date(browserNowMillis()).toISOString();
