const listeners = new Set<(immediate: boolean) => void>();

/**
 * 让运行时调度器在写入提交后重新计算下一次到期时间。
 * 只传递“有变化”这件事；具体要扫什么由调度器自己决定。
 */
export function signalSchedulerChange(immediate = false): void {
  queueMicrotask(() => {
    for (const listener of listeners) listener(immediate);
  });
}

export function onSchedulerChange(listener: (immediate: boolean) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
