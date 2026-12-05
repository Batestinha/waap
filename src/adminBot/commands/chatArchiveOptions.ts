export interface ArchiveOptions {
  canSend(identityId: string, scopeId?: string): Promise<boolean>;
  canGet?(identityId: string, scopeId: string): Promise<boolean>;
  send(scopeId: string, chatId: string, recipientWid: string, requestId: string): Promise<boolean>;
  webChats(identityId: string, scopes: Array<{ scopeId: string; chatIds: string[] }>): Promise<Record<string, string[]>>;
  webLink(scopeId: string, chatId: string, actorWid: string, identityId: string, purpose: 'menu' | 'notice'): Promise<string | undefined>;
}
