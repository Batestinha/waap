export * from '../../../packages/plugin-sdk/src/transport-errors';

export class TransportIngressClosedError extends Error {
  constructor() {
    super('Runtime ingress closed before message handling began.');
    this.name = 'TransportIngressClosedError';
  }
}
