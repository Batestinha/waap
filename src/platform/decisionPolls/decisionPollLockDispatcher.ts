import type { TransportAdapter } from '../transport/transportTypes';
import type { DecisionPollLock } from './decisionPollManager';

export type DecisionPollLockHandler = (
  lock: DecisionPollLock,
  transport: TransportAdapter
) => boolean | void | Promise<boolean | void>;

export class DecisionPollLockDispatcher {
  private readonly handlers = new Map<string, DecisionPollLockHandler[]>();

  register(purpose: string, handler: DecisionPollLockHandler): void {
    const normalizedPurpose = purpose.trim();
    if (!normalizedPurpose) {
      throw new Error('DecisionPoll lock handler purpose is required.');
    }

    this.handlers.set(normalizedPurpose, [
      ...(this.handlers.get(normalizedPurpose) ?? []),
      handler
    ]);
  }

  async dispatch(lock: DecisionPollLock, transport: TransportAdapter): Promise<boolean> {
    const handlers = this.handlers.get(lock.purpose) ?? [];
    let handled = false;

    for (const handler of handlers) {
      const result = await handler(lock, transport);
      if (result !== false) {
        handled = true;
      }
    }

    return handled;
  }
}
