import type { TransportEventHandlers } from '../../transport/transportTypes';
import { TransportIngressClosedError } from '../../transport/transportErrors';

/**
 * Process-local ingress fence used during structural plugin runtime recycle.
 * Once draining starts, new transport callbacks are ignored and shutdown waits
 * for every callback that entered before the fence.
 */
export class RuntimeIngressDrain {
  private accepting: boolean;
  private draining = false;
  private active = 0;
  private readonly waiters = new Set<() => void>();

  constructor(initiallyAccepting = true) {
    this.accepting = initiallyAccepting;
  }

  open(): void {
    if (this.draining) {
      throw new Error('Runtime ingress cannot be reopened after draining starts.');
    }
    this.accepting = true;
  }

  isOpen(): boolean {
    return this.accepting && !this.draining;
  }

  wrap(
    handlers: TransportEventHandlers,
    passthroughHandlerNames: readonly (keyof TransportEventHandlers)[] = []
  ): TransportEventHandlers {
    const passthrough = new Set<string>(passthroughHandlerNames);
    const wrapped: Record<string, unknown> = {};
    for (const [name, handler] of Object.entries(handlers)) {
      if (typeof handler !== 'function') {
        continue;
      }
      wrapped[name] = passthrough.has(name)
        ? (...args: unknown[]) => this.runStartup(() => Reflect.apply(handler, handlers, args))
        : (...args: unknown[]) => this.run(() => Reflect.apply(handler, handlers, args), name === 'onMessage');
    }
    return wrapped as TransportEventHandlers;
  }

  async beginDrain(): Promise<void> {
    this.draining = true;
    this.accepting = false;
    if (this.active === 0) {
      return;
    }
    await new Promise<void>((resolve) => this.waiters.add(resolve));
  }

  private async run(operation: () => unknown, rejectWhenClosed = false): Promise<void> {
    if (!this.accepting) {
      if (rejectWhenClosed) throw new TransportIngressClosedError();
      return;
    }
    await this.track(operation);
  }

  private async runStartup(operation: () => unknown): Promise<void> {
    if (this.draining) {
      return;
    }
    await this.track(operation);
  }

  private async track(operation: () => unknown): Promise<void> {
    this.active += 1;
    try {
      await operation();
    } finally {
      this.active -= 1;
      if (this.active === 0) {
        for (const resolve of this.waiters) {
          resolve();
        }
        this.waiters.clear();
      }
    }
  }
}
