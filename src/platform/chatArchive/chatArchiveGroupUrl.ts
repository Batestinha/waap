import type { PrismaClient } from '@prisma/client';

/** A navigation link only: the archive still checks the viewer's current access. */
export function createChatArchiveGroupUrlResolver(input: {
  db: Pick<PrismaClient, 'waChat' | 'botProfile'>;
  runtimeBindingId: string;
  whatsAppAccountId: string;
  publicUrl: string;
  allowedScopeIds: readonly string[];
  /** The plugin that owns archive scopes (from the declared chat-archive-access host contract); '' = none. */
  scopePluginId: () => string;
  browserLinksEnabled?: (scopeId: string, feature: 'externalAccess' | 'browserLinks') => Promise<boolean>;
  allowHttp?: boolean | undefined;
}): (chatId: string, scopeId?: string, feature?: 'externalAccess' | 'browserLinks') => Promise<string | undefined> {
  const base = new URL(input.publicUrl);
  // https for public sites; WABP's own site may be plain http on a LAN or tailnet (nativeArchiveOrigin).
  if ((base.protocol !== 'https:' && !(input.allowHttp && base.protocol === 'http:'))
    || base.username || base.password || base.search || base.hash || base.pathname !== '/') {
    throw new Error('Chat Archive requires a canonical HTTPS public origin.');
  }
  return async (chatId, scopeId, feature = 'browserLinks') => {
    if (scopeId && !input.allowedScopeIds.includes(scopeId)) return undefined;
    const chat = await input.db.waChat.findFirst({
      where: { runtimeBindingId: input.runtimeBindingId, chatId, context: 'GROUP' },
      select: { id: true, groupId: true }
    });
    if (!chat?.groupId) return undefined;
    const scopes = await input.db.botProfile.findMany({
      where: {
        id: { in: scopeId ? [scopeId] : [...input.allowedScopeIds] },
        whatsAppAccountId: input.whatsAppAccountId,
        kind: { not: 'GLOBAL' },
        pluginInstances: { some: { pluginId: input.scopePluginId(), enabled: true } },
        chats: { some: { groupId: chat.groupId } }
      },
      orderBy: { id: 'asc' },
      select: { id: true }
    });
    const scope = (await Promise.all(scopes.map(async item => !input.browserLinksEnabled ||
      await input.browserLinksEnabled(item.id, feature) ? item : undefined))).find(Boolean);
    if (!scope) return undefined;
    return chatArchiveNavigationUrl(base, scope.id, chat.id);
  };
}

export function chatArchiveNavigationUrl(origin: string | URL, scopeId: string, chatId: string): string {
  const url = new URL(origin);
  url.searchParams.set('chatId', chatId);
  url.searchParams.set('workspace', `scope:${scopeId}`);
  return url.href;
}
