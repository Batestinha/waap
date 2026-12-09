/** The scope does not exist (any more) for this WhatsApp account. */
export class UnknownScopeError extends Error {
  constructor(readonly scopeId: string) {
    super(`Bot Profile not found: ${scopeId}`);
    this.name = 'UnknownScopeError';
  }
}
