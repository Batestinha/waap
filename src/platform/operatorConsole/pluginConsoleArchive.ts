import type { PluginConsoleArchive } from '../../../packages/plugin-sdk/src/console-operations';
import type { ChatArchiveService } from '../chatArchive/chatArchiveService';
import type { ChatArchiveExportService } from '../chatArchive/chatArchiveExportService';
import { OUTBOUND_DOCUMENT_MAX_BYTES } from '../transport/transportFileLoader';
import { countArchivedGroupHistory } from '../chatArchive/archivedGroupHistory';
import type { PluginConsoleScopeDirectory } from './pluginConsoleScopeDirectory';
import type { PluginConsoleGroupDirectory } from './pluginConsoleGroupDirectory';

export interface PluginConsoleArchiveDependencies {
  status: PluginConsoleArchive['status'];
  archive: Pick<ChatArchiveService, 'listChats' | 'summarizeMessageTypes' | 'groupHistoryShareCandidates'>;
  exporter: Pick<ChatArchiveExportService, 'exportChatSet'>;
}

export function createPluginConsoleArchive(input: PluginConsoleArchiveDependencies & {
  assertOperator(): void;
  assertMutation(): void;
  actorWid(): string;
  scopes: PluginConsoleScopeDirectory;
  groups: PluginConsoleGroupDirectory;
}): PluginConsoleArchive {
  const coveredGroups = async (scopeId: string) => {
    input.assertOperator();
    return input.groups.covered(await input.scopes.descendants(scopeId));
  };
  return {
    async status() { input.assertOperator(); return input.status(); },
    async groups(scopeId, since) {
      const groups = await coveredGroups(scopeId);
      if (!groups.length) return [];
      const summaries = new Map((await input.archive.listChats({ chatIds: groups.map(group => group.chatId) }))
        .map(summary => [summary.chatId, summary]));
      const result = [];
      for (const group of groups) {
        const summary = summaries.get(group.chatId);
        const archivedMessageCount = summary?.archivedMessageCount ?? 0;
        const deliverySummary = archivedMessageCount > 0
          ? await input.archive.summarizeMessageTypes({ chatId: group.chatId, ...(since ? { since } : {}), includeExpired: false })
          : { messageCount: 0, messageTypeCounts: {}, placeholderMessageTypeCounts: {} };
        result.push({ chatId: group.chatId, displayName: group.displayName, groupId: group.id,
          scopes: group.chatProfiles.map(link => ({ id: link.botProfile.id, name: link.botProfile.name, kind: link.botProfile.kind })),
          inheritedFromCommunity: Boolean(group.communityMetadata?.linkedParentChatId && group.communityMetadata.linkedParentChatId !== group.chatId),
          archivedMessageCount, firstMessageAt: summary?.firstMessageAt ?? null, lastMessageAt: summary?.lastMessageAt ?? null, deliverySummary });
      }
      return result;
    },
    async group(scopeId, chatId) {
      const group = (await coveredGroups(scopeId)).find(candidate => candidate.chatId === chatId);
      return group ? { chatId: group.chatId, displayName: group.displayName } : undefined;
    },
    async countNativeHistory(scopeId, chatId) {
      const groups = await coveredGroups(scopeId);
      if (!groups.some(group => group.chatId === chatId)) {
        throw Object.assign(new Error(`Managed group ${chatId} is not covered by a Bot Profile ${scopeId}.`), { statusCode: 404 });
      }
      return countArchivedGroupHistory(input.archive, chatId, new Date());
    },
    async exportChatSet(request) {
      const groups = await coveredGroups(request.scopeId);
      if (!groups.some(group => group.chatId === request.chatId)) {
        throw Object.assign(new Error(`Managed group ${request.chatId} is not covered by a Bot Profile ${request.scopeId}.`), { statusCode: 404 });
      }
      if (request.maxBytes !== undefined && (!Number.isSafeInteger(request.maxBytes) || request.maxBytes <= 0)) {
        throw Object.assign(new Error('Archive size limit must be a positive integer.'), { statusCode: 400 });
      }
      // Recheck coverage for each export, then fix the authenticated actor,
      // authorization and size limit regardless of untyped provider fields.
      return input.exporter.exportChatSet({ scopeId: request.scopeId, chatId: request.chatId, format: request.format,
        ...(request.since ? { since: request.since } : {}), ...(request.until ? { until: request.until } : {}),
        overflowStrategy: request.overflowStrategy,
        actorWid: input.actorWid(), skipAuthorization: true,
        maxBytes: Math.min(request.maxBytes ?? OUTBOUND_DOCUMENT_MAX_BYTES, OUTBOUND_DOCUMENT_MAX_BYTES) });
    }
  };
}
