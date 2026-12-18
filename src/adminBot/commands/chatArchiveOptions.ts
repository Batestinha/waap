export interface ArchiveOptions {
  canSend(identityId: string, unitId?: string): Promise<boolean>;
  canGet?(identityId: string, unitId: string): Promise<boolean>;
  send(unitId: string, chatId: string, recipientWid: string, requestId: string): Promise<boolean>;
  webChats(identityId: string, scopes: Array<{ unitId: string; chatIds: string[] }>): Promise<Record<string, string[]>>;
  webLink(unitId: string, chatId: string, actorWid: string, identityId: string, purpose: 'menu' | 'notice'): Promise<string | undefined>;
}
