import type { PluginHookContext, PluginCoveredGroup } from './hook-plugin';
import type { PluginAuditLogger, PluginScopedI18n } from './durable-plugin';
import type { PluginChatArchiveExportInput, ChatArchiveExportDocument, ChatArchiveExportDocumentSet } from './chat-archive';
import type { PluginAction } from './actions';
import type { TransportAdapter } from './transport';

export type PluginOperatorArchiveInput = Omit<PluginChatArchiveExportInput, 'skipAuthorization'>;
export interface PluginOperatorArchiveService {
  assertRecipient?(scopeId: string, chatId: string, recipientWid: string): Promise<void>;
  exportChat(input: PluginOperatorArchiveInput): Promise<ChatArchiveExportDocument>;
  exportChatSet(input: PluginOperatorArchiveInput): Promise<ChatArchiveExportDocumentSet>;
}

/** Supplied only at the authenticated account administration boundary. */
export interface PluginOperatorCapabilities {
  archive: PluginOperatorArchiveService;
  transport: Pick<TransportAdapter, 'getKnownContacts' | 'getUserProfileNames' | 'getGroupParticipants' | 'isKnownContact' | 'sendDocument'>;
  getCurrentBotIdentityId(): string | undefined;
  resolveCoveredGroup(scopeId: string, groupWid: string): Promise<PluginCoveredGroup | undefined>;
  readExecutedActions(input: { scopeId: string; actionType: string }): Promise<Array<{ id: string; groupId: string | null; targetJson: unknown }>>;
  executeActions(input: { scopeId: string; actorIdentityId: string; groupId: string; groupWid: string; actions: PluginAction[] }): Promise<void>;
}

export interface PluginOperatorActionContext extends PluginHookContext {
  operator?: PluginOperatorCapabilities | undefined;
  i18n: Pick<PluginScopedI18n, 'translatorForIdentity'>;
  audit: PluginAuditLogger;
}
