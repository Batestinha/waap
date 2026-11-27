import { archiveDeliveryCommand, type ArchiveOptions } from './chatArchiveOptions';
import type { ChatArchiveNoticeService } from '../../platform/chatArchive/chatArchiveNotice';
import { logger } from '../../platform/logging/logger';
import type { AppConfig } from '../../platform/config/runtimeConfig';
import type { RuntimeConfigService } from '../../platform/config/configModel';
import type {
  ChatArchiveAccessService,
  ChatArchiveChatSummary,
  ChatArchiveExportService,
  ChatArchiveService
} from '../../platform/chatArchive';
import type { AuditLogger } from '../../platform/audit/auditLog';
import type { CommandContext, CommandRouter } from '../router/commandRouter';
import type { FlowEngine } from '../flows/flowEngine';
import {
  CHAT_ARCHIVE_OTHER_SCOPE_ID,
  registerChatArchiveFlow,
  startChatArchiveFlow,
  type ChatArchiveFlowScopeChoice
} from './chatArchiveFlow';

export interface ChatArchiveCommandServices {
  archive: ChatArchiveService;
  access: ChatArchiveAccessService;
  exporter: ChatArchiveExportService;
  runtimeConfig: RuntimeConfigService;
  config: AppConfig;
  flowEngine: FlowEngine;
  audit?: AuditLogger | undefined;
  options?: ArchiveOptions | undefined;
  notice?: Pick<ChatArchiveNoticeService, 'sendForInvocation'> & Partial<Pick<ChatArchiveNoticeService, 'sendForSelection'>> | undefined;
}

const ARCHIVE_COMMAND_META = {
  plane: 'system' as const,
  invocation: 'either' as const,
  conversation: 'group_ack_then_private' as const,
  mutation: 'durable' as const,
  auditAction: 'chat.archive'
};

export function registerChatArchiveCommands(router: CommandRouter, services: ChatArchiveCommandServices): void {
  registerChatArchiveFlow(services);
  const options = services.options;
  if (options) router.register('chatarchive', 'delivery', {
    plane: 'system', invocation: 'either', conversation: 'same_chat', mutation: 'durable', auditAction: 'chat.archive.delivery',
    help: { familyKey: 'core.help.family.chatArchive', descriptionKey: 'core.archive.deliveryHelp', usage: '/chatarchive delivery [on|off]' }
  }, ctx => archiveDeliveryCommand(ctx, options));
  router.register('chatarchive', '*', {
    ...ARCHIVE_COMMAND_META,
    assistant: {
      summary: 'Open the guided chat archive browser to download or search one or more readable conversations.',
      intentTags: ['archive', 'history', 'search', 'download', 'transcript', 'document', 'pdf', 'html'],
      argumentHints: [
        'Use /chatarchive --get [--<groupname>--] for private delivery of PDF, HTML, or a Chatarchive link. Use /chatarchive for the guided browser, /chatarchive --search <query> to search readable chats, or /chatarchive --search --<groupname>-- <query> for a named group. In groups, search stays within that group’s scope.'
      ],
      examples: ['/chatarchive --get', '/chatarchive --get --Praia da California--', '/chatarchive', '/chatarchive --search meeting point', '/chatarchive --search --Praia da California-- marés'],
      executable: true,
      requiresConfirmation: true
    },
    help: {
      familyKey: 'core.help.family.chatArchive',
      descriptionKey: 'core.help.description.chatArchive',
      usage: '/chatarchive [--get [--<groupname>--] | --search [--<groupname>--] <query>]',
      order: 10
    }
  }, async (ctx) => startArchiveBrowser(ctx, services));
}

async function startArchiveBrowser(ctx: CommandContext, services: ChatArchiveCommandServices) {
  const deliver = /^--get(?:\s+--(.+?)--)?$/u.exec(ctx.command.rawArgs.trim());
  const search = deliver ? undefined : parseArchiveSearchArguments(ctx.command.rawArgs);
  if (search === null) {
    return { handled: true, text: ctx.t('core.archive.usage'), messageSlot: { key: 'core.archive.usage' } };
  }
  if (!services.options) await services.notice?.sendForInvocation(ctx).catch(() => {
    logger.warn({ messageId: ctx.message.id }, 'Unable to queue the private chat archive notice');
  });
  let inventory = await readableArchiveInventory(ctx, services);
  let chooseScope = false;
  if (deliver) {
    const wanted = deliver[1] && normalizeTitle(deliver[1]);
    const groups = inventory.chats.filter(chat => chat.chatId.endsWith('@g.us'));
    const exact = wanted ? groups.filter(chat => normalizeTitle(chatLabel(chat)) === wanted) : [];
    const allowed = wanted ? (exact.length ? exact : groups.filter(chat => normalizeTitle(chatLabel(chat)).includes(wanted)))
      : ctx.message.context === 'group' ? groups.filter(chat => chat.chatId === ctx.message.chatId) : groups;
    const ids = new Set(allowed.map(chat => chat.chatId));
    const visible = await Promise.all(inventory.scopeChoices.map(async scope =>
      scope.scopeId === CHAT_ARCHIVE_OTHER_SCOPE_ID || !ctx.actor || !services.options?.canGet
        || await services.options.canGet(ctx.actor.identityAddress.identityId, scope.scopeId)));
    const choices = inventory.scopeChoices.filter((_scope, index) => visible[index]).map(scope => ({ ...scope,
      chatIds: scope.chatIds.filter(chat => ids.has(chat))
    })).filter(scope => scope.chatIds.length > 0);
    if (!choices.length) {
      return { handled: true, text: ctx.t('core.archive.empty'), messageSlot: { key: 'core.archive.empty' } };
    }
    return startChatArchiveFlow(services, {
      context: ctx, candidates: archiveFlowCandidates(allowed.filter(chat =>
        choices.some(scope => scope.chatIds.includes(chat.chatId))), ctx), scopeChoices: choices,
      selfService: true, selectOneChat: true
    });
  }
  if (search && ctx.message.context === 'group') {
    const scopes = inventory.scopeChoices.filter(scope => ctx.scopeId
      ? scope.scopeId === ctx.scopeId
      : scope.scopeId !== CHAT_ARCHIVE_OTHER_SCOPE_ID && scope.chatIds.includes(ctx.message.chatId));
    if (scopes.length) {
      const ids = new Set(scopes.flatMap(scope => scope.chatIds));
      inventory = { chats: inventory.chats.filter(chat => ids.has(chat.chatId)), scopeChoices: scopes };
      chooseScope = scopes.length > 1;
    } else {
      const chats = inventory.chats.filter(chat => chat.chatId === ctx.message.chatId);
      inventory = { chats, scopeChoices: buildScopeChoices(chats, [], ctx) };
    }
  }
  if (search?.groupName) {
    const name = normalizeTitle(search.groupName);
    const groups = inventory.chats.filter(chat => chat.chatId.endsWith('@g.us'));
    const exact = groups.filter(chat => normalizeTitle(chatLabel(chat)) === name);
    const chats = exact.length ? exact : groups.filter(chat => normalizeTitle(chatLabel(chat)).includes(name));
    if (!chats.length) return { handled: true, text: ctx.t('core.archive.search.noGroup', { name: search.groupName }), messageSlot: { key: 'core.archive.search.noGroup' } };
    const ids = new Set(chats.map(chat => chat.chatId));
    inventory = { chats, scopeChoices: inventory.scopeChoices
      .map(scope => ({ ...scope, chatIds: scope.chatIds.filter(id => ids.has(id)) }))
      .filter(scope => scope.chatIds.length > 0) };
    chooseScope = chooseScope && inventory.scopeChoices.length > 1;
  }
  if (inventory.chats.length === 0) {
    const hasDelivery = ctx.actor && services.options && (await services.options.memberScopes(ctx.actor.identityAddress.identityId).catch(() => [])).length > 0;
    return { handled: true, text: [ctx.t('core.archive.empty'), ...(hasDelivery ? [ctx.t('core.archive.deliveryUsage')] : [])].join('\n\n') };
  }
  return startChatArchiveFlow(services, {
    context: ctx,
    candidates: archiveFlowCandidates(inventory.chats, ctx),
    scopeChoices: inventory.scopeChoices,
    searchQuery: search?.query,
    selectOneChat: Boolean(search?.groupName),
    chooseScope
  });
}

async function readableArchiveInventory(
  ctx: CommandContext,
  services: ChatArchiveCommandServices
): Promise<{ chats: ChatArchiveChatSummary[]; scopeChoices: ChatArchiveFlowScopeChoice[] }> {
  const policy = await services.runtimeConfig.chatArchivePolicy(services.config);
  const readable = await services.access.readableChatsForActor(actorWid(ctx), policy);
  if (readable.kind === 'some' && readable.chatIds.length === 0) {
    return { chats: [], scopeChoices: [] };
  }
  const chats = await services.archive.listChats(
    readable.kind === 'some' ? { chatIds: readable.chatIds } : {}
  );
  if (chats.length === 0) {
    return { chats: [], scopeChoices: [] };
  }
  const readableScopes = await services.access.readableScopesForActor(actorWid(ctx), policy);
  return { chats, scopeChoices: buildScopeChoices(chats, readableScopes, ctx) };
}

function buildScopeChoices(
  chats: ChatArchiveChatSummary[],
  scopes: Awaited<ReturnType<ChatArchiveAccessService['readableScopesForActor']>>,
  ctx: CommandContext
): ChatArchiveFlowScopeChoice[] {
  const availableChatIds = new Set(chats.map((chat) => chat.chatId));
  const readableScopes = scopes
    .map((scope) => ({
      scopeId: scope.scopeId,
      name: scope.scopeName,
      chatIds: scope.chatIds.filter((chatId) => availableChatIds.has(chatId))
    }))
    .filter((scope) => scope.chatIds.length > 0);
  const duplicateScopeNames = duplicateLabels(readableScopes.map((scope) => scope.name));
  const scoped = readableScopes.map((scope) => ({
    scopeId: scope.scopeId,
    label: duplicateScopeNames.has(normalizeTitle(scope.name))
      ? ctx.t('core.archive.flow.scopeOptionQualified', { label: scope.name, scopeId: scope.scopeId })
      : scope.name,
    chatIds: scope.chatIds
  }));
  const scopedChatIds = new Set(scoped.flatMap((scope) => scope.chatIds));
  const otherChatIds = chats.map((chat) => chat.chatId).filter((chatId) => !scopedChatIds.has(chatId));
  const choices = [
    ...scoped,
    ...(otherChatIds.length > 0 ? [{
      scopeId: CHAT_ARCHIVE_OTHER_SCOPE_ID,
      label: ctx.t('core.archive.flow.otherScope'),
      chatIds: otherChatIds
    }] : [])
  ];
  return choices.length > 0 ? choices : [{
    scopeId: CHAT_ARCHIVE_OTHER_SCOPE_ID,
    label: ctx.t('core.archive.flow.availableScope'),
    chatIds: chats.map((chat) => chat.chatId)
  }];
}

function archiveFlowCandidates(chats: ChatArchiveChatSummary[], ctx: CommandContext) {
  const duplicateTitles = duplicateLabels(chats.map(chatLabel));
  return chats.map((chat) => {
    const title = duplicateTitles.has(normalizeTitle(chatLabel(chat)))
      ? ctx.t('core.archive.flow.chatTitleQualified', { label: chatLabel(chat), chatId: chat.chatId })
      : chatLabel(chat);
    return {
      chatId: chat.chatId,
      title,
      label: ctx.t('core.archive.flow.archiveOption', {
        label: title,
        count: chat.archivedMessageCount
      })
    };
  });
}

function duplicateLabels(labels: string[]): Set<string> {
  const counts = new Map<string, number>();
  for (const label of labels) {
    const normalized = normalizeTitle(label);
    counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
  }
  return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([label]) => label));
}

function chatLabel(chat: ChatArchiveChatSummary): string {
  return chat.chatDisplayName || chat.groupDisplayName || chat.chatId;
}
function normalizeTitle(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}
function actorWid(ctx: CommandContext): string {
  if (!ctx.actor) {
    throw new Error('Chat archive commands require an authoritative message actor.');
  }
  return ctx.actor.wid;
}

/** Read rawArgs: tokenization would strip apostrophes and split the group delimiter. */
export function parseArchiveSearchArguments(rawArgs: string): { query: string; groupName?: string } | undefined | null {
  const raw = rawArgs.trim();
  if (!raw) return undefined;
  const command = /^--search(?:\s+([\s\S]*))?$/u.exec(raw);
  if (!command) return null;
  const rest = command[1]?.trim() ?? '';
  if (!rest) return null;
  if (!rest.startsWith('--')) return { query: rest };
  const scoped = /^--(.+?)--\s+([\s\S]+)$/u.exec(rest);
  const groupName = scoped?.[1]?.trim();
  const query = scoped?.[2]?.trim();
  return groupName && query ? { groupName, query } : null;
}
