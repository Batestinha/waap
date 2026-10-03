import type { PluginHookContext } from './hook-plugin';
import type { PluginDiagnosticLogger } from './command-plugin';
import type { TranslateFn } from './i18n';
import type { ChatArchiveExportDocument, ChatArchiveExportDocumentSet, PluginChatArchiveExportInput } from './chat-archive';

/** Host-owned archive export and recipient locale capabilities. */
export interface ArchiveHookPluginContext extends PluginHookContext {
  logger: PluginDiagnosticLogger;
  i18n: { translatorForIdentity(identityId: string, scopeId?: string | undefined): Promise<TranslateFn> };
  exportChatArchive?(input: PluginChatArchiveExportInput): Promise<ChatArchiveExportDocument>;
  exportChatArchiveSet?(input: PluginChatArchiveExportInput): Promise<ChatArchiveExportDocumentSet>;
}
