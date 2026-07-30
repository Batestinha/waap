export type SessionLinkerTransportStopResult =
  | { status: 'stopped' }
  | { status: 'timed_out' }
  | { status: 'failed'; error: unknown };

export async function stopSessionLinkerTransport(
  stop: () => Promise<void>,
  timeoutMs: number
): Promise<SessionLinkerTransportStopResult> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutResult = new Promise<SessionLinkerTransportStopResult>((resolve) => {
    timeout = setTimeout(() => resolve({ status: 'timed_out' }), timeoutMs);
    if (typeof timeout === 'object' && typeof timeout.unref === 'function') {
      timeout.unref();
    }
  });
  const stopResult = Promise.resolve()
    .then(stop)
    .then<SessionLinkerTransportStopResult>(() => ({ status: 'stopped' }))
    .catch<SessionLinkerTransportStopResult>((error: unknown) => ({ status: 'failed', error }));

  try {
    return await Promise.race([stopResult, timeoutResult]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}
