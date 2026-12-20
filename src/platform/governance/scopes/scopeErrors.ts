/** The scope does not exist (any more) for this WhatsApp account. */
export class UnknownScopeError extends Error {
  constructor(readonly profileId: string) {
    super(`Bot Profile not found: ${profileId}`);
    this.name = 'UnknownScopeError';
  }
}
