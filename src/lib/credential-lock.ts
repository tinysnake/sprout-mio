type CredentialLockState = { tail: Promise<void> };

const scope = globalThis as typeof globalThis & {
  sproutCredentialLock?: CredentialLockState;
};

/** 同一进程内的凭据操作串行化；HMR 不会重置队列。 */
export async function withCredentialLock<T>(work: () => Promise<T> | T): Promise<T> {
  const state = (scope.sproutCredentialLock ??= { tail: Promise.resolve() });
  const previous = state.tail;
  let release = () => {};
  state.tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await work();
  } finally {
    release();
  }
}
