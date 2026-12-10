/**
 * Serializes async work that shares a key in this JavaScript realm.
 *
 * A later caller waits until the earlier caller's promise settles, including
 * when that call failed. This does not coordinate other tabs, other devices,
 * or other browser profiles — those can still race through localStorage.
 */
const tails = new Map<string, Promise<unknown>>();

export function withWriteLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  tails.set(
    key,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}
