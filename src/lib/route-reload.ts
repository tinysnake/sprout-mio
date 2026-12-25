export const ROUTE_RELOAD_WINDOW_MS = 1_000;

export type RouteReloadTime = {
  now: () => number;
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

export type RouteReload = {
  /** 参与一次重取，重取完成后 resolve。 */
  request: () => Promise<void>;
  stop: () => void;
};

export function createRouteReload({
  reload,
  time,
  windowMs = ROUTE_RELOAD_WINDOW_MS,
}: {
  reload: () => Promise<unknown> | void;
  time: RouteReloadTime;
  windowMs?: number;
}): RouteReload {
  let stopped = false;
  let running = false;
  let dirty = false;
  let timer: unknown;
  let windowStart = Number.NEGATIVE_INFINITY;
  // 本轮重取要结算的调用方。重取期间到的请求进下一轮，不提前 resolve。
  let waiters: Array<() => void> = [];

  function settle(waiting: Array<() => void>) {
    for (const resolve of waiting) resolve();
  }

  function clearTimer() {
    if (timer === undefined) return;
    time.clearTimeout(timer);
    timer = undefined;
  }

  function schedule(delayMs: number) {
    clearTimer();
    timer = time.setTimeout(
      () => {
        timer = undefined;
        void run();
      },
      Math.max(0, delayMs),
    );
  }

  async function run() {
    if (stopped || running) return;
    clearTimer();
    running = true;
    windowStart = time.now();
    const batch = waiters;
    waiters = [];
    try {
      await reload();
    } catch {
      // 反应式重取失败按下一轮再试，不把错误抛回事件处理器。
    } finally {
      running = false;
      settle(batch);
      if (!stopped && dirty) {
        dirty = false;
        schedule(windowStart + windowMs - time.now());
      }
    }
  }

  return {
    request() {
      if (stopped) return Promise.resolve();
      const joined = new Promise<void>((resolve) => waiters.push(resolve));
      const wait = windowStart + windowMs - time.now();
      if (running || wait > 0) {
        dirty = true;
        if (!running) schedule(wait);
        return joined;
      }
      void run();
      return joined;
    },
    stop() {
      stopped = true;
      dirty = false;
      clearTimer();
      const waiting = waiters;
      waiters = [];
      settle(waiting);
    },
  };
}

/**
 * 同一 Router 共用一份窗口：页面里每个反应式来源都从这里取，不各自起计时器。
 * 键是 router 实例本身，卸载不需要清理。
 */
const reloads = new WeakMap<object, RouteReload>();

export type RouteReloadTarget = { invalidate: () => Promise<unknown> | void };

const defaultTime: RouteReloadTime = {
  now: Date.now,
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) =>
    globalThis.clearTimeout(handle as Parameters<typeof globalThis.clearTimeout>[0]),
};

export function requestRouteReload(router: RouteReloadTarget): Promise<void> {
  let reload = reloads.get(router);
  if (!reload) {
    reload = createRouteReload({ reload: () => router.invalidate(), time: defaultTime });
    reloads.set(router, reload);
  }
  return reload.request();
}
