import type { PrismaClient } from '@prisma/client';
import type { PluginOperatorCapabilities, PluginOperatorArchiveInput } from '../../../../packages/plugin-sdk/src/operator-actions';
import type { PluginCoveredGroup } from '../../../../packages/plugin-sdk/src/hook-plugin';
import type { ChatArchiveExportService } from '../../chatArchive/chatArchiveExportService';
import type { PluginManifest } from '../manifest';
import type { PluginScopeResolver } from './pluginScopeResolver';
import type { PluginActionExecutor } from './pluginActionExecutor';
import { OUTBOUND_DOCUMENT_MAX_BYTES } from '../../transport/transportFileLoader';

export function createPluginOperatorCapabilities(input: {
  db: Pick<PrismaClient, 'botProfile' | 'auditLog' | 'unit'>;
  accountId: string;
  manifest: PluginManifest;
  scopeResolver: Pick<PluginScopeResolver, 'resolveGroupScopes' | 'resolveEffectiveScopeIds'> & Partial<Pick<PluginScopeResolver, 'scopesAreUnits'>>;
  archive: Pick<ChatArchiveExportService, 'exportChat' | 'exportChatSet'>;
  archivePolicy?: (() => Promise<import('../../chatArchive/chatArchiveService').ChatArchivePolicy>) | undefined;
  canReadArchive?: ((recipientWid: string, chatId: string) => Promise<boolean>) | undefined;
  actions: Pick<PluginActionExecutor, 'executeMany'>;
  transport: PluginOperatorCapabilities['transport'];
  getCurrentBotIdentityId(): string | undefined;
  /** Member reads with the synced-roster fallback (Core API 0.3.46); the transport's live read otherwise. */
  groupParticipants?: ((groupWid: string) => Promise<import('../../../../packages/plugin-sdk/src/transport').GroupParticipant[]>) | undefined;
  crewWorkers?: (() => Promise<import('../../../../packages/plugin-sdk/src/operator-actions').PluginCrewWorker[]>) | undefined;
}): PluginOperatorCapabilities {
  const assertScope = async (scopeId: string) => {
    const scope = await input.scopeResolver.scopesAreUnits?.()
      ? await input.db.unit.findUnique({ where: { id: scopeId }, select: { id: true } })
      : await input.db.botProfile.findFirst({ where: { id: scopeId, whatsAppAccountId: input.accountId }, select: { id: true } });
    if (!scope) throw Object.assign(new Error('Unknown operator plugin scope.'), { statusCode: 404 });
  };
  const resolveCoveredGroup = async (scopeId: string, groupWid: string): Promise<PluginCoveredGroup | undefined> => {
    await assertScope(scopeId);
    for (const group of await input.scopeResolver.resolveGroupScopes(groupWid)) {
      if (group.scopeId === scopeId) return { ...group, scopeId };
      const effective = await input.scopeResolver.resolveEffectiveScopeIds(group.scopeId);
      if (effective.includes(scopeId)) return { ...group, scopeId };
    }
    return undefined;
  };
  const assertRecipient = async (scopeId: string, chatId: string, recipientWid: string) => {
    if (!await resolveCoveredGroup(scopeId, chatId) || !await input.canReadArchive?.(recipientWid, chatId)) {
      throw Object.assign(new Error('Recipient cannot read this group archive.'), { statusCode: 403 });
    }
  };
  const exportInput = async (request: PluginOperatorArchiveInput) => {
    if (request.maxBytes !== undefined && (!Number.isSafeInteger(request.maxBytes) || request.maxBytes <= 0)) {
      throw Object.assign(new Error('Archive size limit must be a positive integer.'), { statusCode: 400 });
    }
    if (!(await resolveCoveredGroup(request.scopeId, request.chatId))) {
      throw Object.assign(new Error('Archive chat is not covered by the selected scope.'), { statusCode: 403 });
    }
    return { scopeId: request.scopeId, policy: await input.archivePolicy?.(), actorWid: request.actorWid, chatId: request.chatId, format: request.format,
      since: request.since, until: request.until, overflowStrategy: request.overflowStrategy,
      maxBytes: Math.min(request.maxBytes ?? OUTBOUND_DOCUMENT_MAX_BYTES, OUTBOUND_DOCUMENT_MAX_BYTES),
      skipAuthorization: false };
  };
  return {
    transport: {
      getKnownContacts: () => input.transport.getKnownContacts(),
      getUserProfileNames: wids => input.transport.getUserProfileNames(wids),
      getGroupParticipants: wid => input.groupParticipants ? input.groupParticipants(wid) : input.transport.getGroupParticipants(wid),
      isKnownContact: wid => input.transport.isKnownContact(wid),
      sendDocument: (chatId, file, options) => input.transport.sendDocument(chatId, file, options)
    },
    getCurrentBotIdentityId: input.getCurrentBotIdentityId,
    crewWorkers: async () => input.crewWorkers ? input.crewWorkers() : [],
    resolveCoveredGroup,
    archive: {
      assertRecipient,
      exportChat: async request => input.archive.exportChat(await exportInput(request)),
      exportChatSet: async request => input.archive.exportChatSet(await exportInput(request))
    },
    readExecutedActions: async request => {
      await assertScope(request.scopeId);
      return input.db.auditLog.findMany({ where: { scopeId: request.scopeId, action: 'plugin.action.executed',
        AND: [{ targetJson: { path: ['pluginId'], equals: input.manifest.pluginId } },
          { targetJson: { path: ['actionType'], equals: request.actionType } }] },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true, groupId: true, targetJson: true } });
    },
    executeActions: async request => {
      const group = await resolveCoveredGroup(request.scopeId, request.groupWid);
      if (!group || group.groupId !== request.groupId) {
        throw Object.assign(new Error('Operator plugin action group is not covered by the selected scope.'), { statusCode: 403 });
      }
      return input.actions.executeMany({ pluginId: input.manifest.pluginId, manifest: input.manifest,
        scopeId: request.scopeId, actorIdentityId: request.actorIdentityId,
        groupId: group.groupId, groupWid: group.groupWid, managementMode: group.managementMode, actions: request.actions });
    }
  };
}
