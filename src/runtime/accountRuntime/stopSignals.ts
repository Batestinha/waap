interface SignalTarget {
  removeAllListeners(event: 'SIGINT' | 'SIGTERM'): unknown;
  on(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
}

/**
 * Makes `shutdown` the only SIGINT/SIGTERM handler of the account runtime.
 *
 * Libraries add their own once-listeners: Prisma's binary engine kills its query engine on the first
 * SIGINT/SIGTERM (registered when the client is constructed), so the drain's very first write failed with
 * "Connection has not been opened" (GIZ, 11-30 10:12:07Z). shutdown() stops every helper in order and must
 * explicitly disconnect Prisma after the final database write. The listener stays registered, so a repeated signal is ignored instead of
 * taking Node's default action.
 */
export function takeOverStopSignals(shutdown: () => void, target: SignalTarget = process): void {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    target.removeAllListeners(signal);
    target.on(signal, shutdown);
  }
}
