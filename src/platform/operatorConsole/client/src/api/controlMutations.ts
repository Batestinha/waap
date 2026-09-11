const queues = new Map<string, Promise<unknown>>();

/** Serialize preset and individual saves for a runtime, including failed saves. */
export function queueControlMutation<T>(runtimeBindingId: string | undefined, run: () => Promise<T>): Promise<T> {
  const key = runtimeBindingId ?? 'console';
  const result = (queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(run);
  queues.set(key, result);
  void result.finally(() => { if (queues.get(key) === result) queues.delete(key); }).catch(() => undefined);
  return result;
}
