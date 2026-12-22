export * from '../../../packages/plugin-sdk/src/transport-errors';

export class TransportIngressClosedError extends Error {
  constructor() {
    super('Runtime ingress closed before message handling began.');
    this.name = 'TransportIngressClosedError';
  }
}

/** The transport is healthy. A worker failed after starting an operation, so retry safety is unknown. */
export class PluginHandlerInterrupted extends Error {
  constructor(cause: unknown) {
    super('Plugin worker interrupted while handling a message', { cause });
    this.name = 'PluginHandlerInterrupted';
  }
}
