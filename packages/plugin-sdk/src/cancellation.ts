const cancellationBrand = Symbol.for('@waaps/plugin-sdk/assistant-cancelled');

export class AssistantCancelledError extends Error {
  readonly [cancellationBrand] = true;
  constructor(message = 'Assistant request cancelled.') {
    super(message);
    this.name = 'AssistantCancelledError';
  }
}

export function throwIfAborted(signal?: AbortSignal | undefined): void {
  if (!signal?.aborted) {
    return;
  }
  const reason = signal.reason;
  if (reason instanceof Error) {
    throw reason;
  }
  throw new AssistantCancelledError(typeof reason === 'string' ? reason : undefined);
}

export function isAssistantCancellation(error: unknown): boolean {
  return (typeof error === 'object' && error !== null &&
    Reflect.get(error, cancellationBrand) === true) || error instanceof AssistantCancelledError ||
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError');
}

