import { createRouter as createTanStackRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";

const PRELOAD_STALE_TIME_MS = 2_000;

export function getRouter() {
  const router = createTanStackRouter({
    routeTree,
    scrollRestoration: false,
    defaultPreload: "intent",
    defaultPreloadStaleTime: PRELOAD_STALE_TIME_MS,
  });

  return router;
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
