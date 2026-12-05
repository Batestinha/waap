/** The scope does not exist (any more) for this WhatsApp account. */
export class UnknownScopeError extends Error {
  constructor(readonly scopeId: string) {
    super(`Shared Settings entry not found: ${scopeId}`);
    this.name = 'UnknownScopeError';
  }
}
