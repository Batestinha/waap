import type { PluginTranslationService } from './i18n';
import type { PluginHookContext } from './hook-plugin';
import type { PluginDiagnosticLogger } from './command-plugin';
import type { TranslateFn } from './i18n';
import type {
  ChatArchiveExportDocument, ChatArchiveExportDocumentSet, ChatArchiveNativeHistoryCount, PluginChatArchiveExportInput,
  PluginNativeHistoryCountInput
} from './chat-archive';

/** Host-owned archive export and recipient locale capabilities. */
export interface ArchiveHookPluginContext extends PluginHookContext {
  unitId?: string | undefined;
  profileId?: string | undefined;
  logger: PluginDiagnosticLogger;
  i18n: Partial<PluginTranslationService> & { translatorForIdentity(identityId: string, scopeId?: string | undefined): Promise<TranslateFn> };
  exportChatArchive?(input: PluginChatArchiveExportInput): Promise<ChatArchiveExportDocument>;
  exportChatArchiveSet?(input: PluginChatArchiveExportInput): Promise<ChatArchiveExportDocumentSet>;
  /** Core API 0.3.72: what a native history share could carry from the archive. Refused for a chat outside the scope. */
  countNativeHistory?(input: PluginNativeHistoryCountInput): Promise<ChatArchiveNativeHistoryCount>;
}
