import type { AppConfig } from '../../platform/config/runtimeConfig';
import type { RuntimeConfigService } from '../../platform/config/configModel';
import {
  formatChatArchiveAuthor,
  type ChatArchiveAccessService,
  type ChatArchiveChatSummary,
  type ChatArchiveExportService,
  type ChatArchiveSearchResult,
  type ChatArchiveService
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

  router.register('chatarchive', 'search', {
    ...ARCHIVE_COMMAND_META,
    assistant: {
      summary: 'Search readable chat archives, show matching messages, and start the guided downloader for matching chats.',
      intentTags: ['archive', 'history', 'search', 'download', 'transcript', 'document', 'pdf', 'html'],
      argumentHints: [
        '<search string; required>',
        '[exact group title; optional leading selector that must match the complete readable group title]'
      ],
      examples: [
        '/chatarchive search incident report',
        '/chatarchive search "Launch Group" incident report'
      ],
      executable: true,
      requiresConfirmation: false
    },
    help: {
      familyKey: 'core.help.family.chatArchive',
      descriptionKey: 'core.help.description.chatArchiveSearch',
      usage: '/chatarchive search [exact group title] search string',
      order: 20
    }
  }, async (ctx) => startArchiveSearch(ctx, services));

  router.register('chatarchive', '*', {
    ...ARCHIVE_COMMAND_META,
    assistant: {
      summary: 'Start the guided chat archive downloader. The caller selects one or more readable archives, then chooses PDF or HTML.',
      intentTags: ['archive', 'history', 'download', 'transcript', 'document', 'pdf', 'html'],
      argumentHints: [
        'Do not add arguments. The guided flow asks the caller to choose a scope when needed, select archives, and choose one format.'
      ],
      examples: ['/chatarchive'],
      executable: true,
      requiresConfirmation: false
    },
    help: {
      familyKey: 'core.help.family.chatArchive',
      descriptionKey: 'core.help.description.chatArchive',
      usage: '/chatarchive',
      order: 10
    }
  }, async (ctx) => startArchiveBrowser(ctx, services));
}

async function startArchiveBrowser(ctx: CommandContext, services: ChatArchiveCommandServices) {
  if (ctx.command.args.length > 0) {
    return { handled: true, text: ctx.t('core.archive.usage') };
  }
  const inventory = await readableArchiveInventory(ctx, services);
  if (inventory.chats.length === 0) {
    return { handled: true, text: ctx.t('core.archive.empty') };
  }
  return startChatArchiveFlow(services, {
    context: ctx,
    mode: 'browse',
    candidates: archiveFlowCandidates(inventory.chats, ctx),
    scopeChoices: inventory.scopeChoices,
    initialPreface: ctx.t('core.archive.flow.choosePreface')
  });
}

async function startArchiveSearch(ctx: CommandContext, services: ChatArchiveCommandServices) {
  const raw = ctx.command.args.join(' ').trim();
  if (!raw) {
    return { handled: true, text: ctx.t('core.archive.search.usage') };
  }
  const inventory = await readableArchiveInventory(ctx, services);
  if (inventory.chats.length === 0) {
    return { handled: true, text: ctx.t('core.archive.empty') };
  }

  const target = resolveExactTitlePrefix(ctx.command.args, inventory.chats);
  const query = target.kind === 'matched' ? target.query : raw;
  if (!query) {
    return { handled: true, text: ctx.t('core.archive.search.usage') };
  }
  const readableChatIds = target.kind === 'matched'
    ? target.chats.map((chat) => chat.chatId)
    : inventory.chats.map((chat) => chat.chatId);
  const results = await services.archive.search({
    query,
    chatIds: readableChatIds,
    limit: 100
  });
  if (results.length === 0) {
    return { handled: true, text: ctx.t('core.archive.search.noMatches') };
  }

  const matchesByChat = groupSearchResults(results);
  const matchedChats = inventory.chats.filter((chat) => matchesByChat.has(chat.chatId));
  if (matchedChats.length === 0) {
    return { handled: true, text: ctx.t('core.archive.search.noMatches') };
  }
  const scopeChoices = scopeChoicesForChats(inventory.scopeChoices, matchedChats.map((chat) => chat.chatId));
  const duplicateTitles = duplicateChatTitles(matchedChats);
  const candidates = matchedChats.map((chat) => ({
    chatId: chat.chatId,
    label: searchArchiveChoiceLabel(
      chat,
      matchesByChat.get(chat.chatId) ?? [],
      duplicateTitles.has(normalizeTitle(chatLabel(chat))),
      ctx
    )
  }));
  return startChatArchiveFlow(services, {
    context: ctx,
    mode: 'search',
    candidates,
    scopeChoices,
    initialPreface: renderSearchResults(query, results, ctx)
  });
}

async function readableArchiveInventory(
  ctx: CommandContext,
  services: ChatArchiveCommandServices
): Promise<{
  chats: ChatArchiveChatSummary[];
  scopeChoices: ChatArchiveFlowScopeChoice[];
}> {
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
  return {
    chats,
    scopeChoices: buildScopeChoices(chats, readableScopes, ctx)
  };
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
      ? ctx.t('core.archive.flow.scopeOptionQualified', {
          label: scope.name,
          scopeId: scope.scopeId
        })
      : scope.name,
    chatIds: scope.chatIds
  }));
  const scopedChatIds = new Set(scoped.flatMap((scope) => scope.chatIds));
  const otherChatIds = chats
    .map((chat) => chat.chatId)
    .filter((chatId) => !scopedChatIds.has(chatId));
  const choices = [
    ...scoped,
    ...(otherChatIds.length > 0 ? [{
      scopeId: CHAT_ARCHIVE_OTHER_SCOPE_ID,
      label: ctx.t('core.archive.flow.otherScope'),
      chatIds: otherChatIds
    }] : [])
  ];
  return choices.length > 0
    ? choices
    : [{
        scopeId: CHAT_ARCHIVE_OTHER_SCOPE_ID,
        label: ctx.t('core.archive.flow.availableScope'),
        chatIds: chats.map((chat) => chat.chatId)
      }];
}

function scopeChoicesForChats(
  scopes: ChatArchiveFlowScopeChoice[],
  chatIds: string[]
): ChatArchiveFlowScopeChoice[] {
  const matched = new Set(chatIds);
  return scopes
    .map((scope) => ({
      ...scope,
      chatIds: scope.chatIds.filter((chatId) => matched.has(chatId))
    }))
    .filter((scope) => scope.chatIds.length > 0);
}

type ExactTitlePrefixResolution =
  | { kind: 'none' }
  | { kind: 'matched'; chats: ChatArchiveChatSummary[]; query: string };

function resolveExactTitlePrefix(
  args: string[],
  chats: ChatArchiveChatSummary[]
): ExactTitlePrefixResolution {
  const groupChats = chats.filter((chat) => chat.context === 'group');
  const matches: Array<{
    chats: ChatArchiveChatSummary[];
    query: string;
    title: string;
    consumedArgs: number;
  }> = [];
  for (let consumedArgs = 1; consumedArgs < args.length; consumedArgs += 1) {
    const title = normalizeTitle(args.slice(0, consumedArgs).join(' '));
    const matchingChats = groupChats.filter((chat) => archiveHumanTitles(chat).some((candidate) =>
      normalizeTitle(candidate) === title));
    if (matchingChats.length > 0) {
      matches.push({
        chats: matchingChats,
        query: args.slice(consumedArgs).join(' ').trim(),
        title,
        consumedArgs
      });
    }
  }
  const longest = matches.sort((left, right) =>
    right.title.length - left.title.length || right.consumedArgs - left.consumedArgs)[0];
  return longest
    ? { kind: 'matched', chats: uniqueChats(longest.chats), query: longest.query }
    : { kind: 'none' };
}

function groupSearchResults(results: ChatArchiveSearchResult[]): Map<string, ChatArchiveSearchResult[]> {
  const grouped = new Map<string, ChatArchiveSearchResult[]>();
  for (const result of results) {
    grouped.set(result.chatId, [...(grouped.get(result.chatId) ?? []), result]);
  }
  return grouped;
}

function renderSearchResults(
  query: string,
  results: ChatArchiveSearchResult[],
  ctx: CommandContext
): string {
  const lines = results.slice(0, 20).map((result, index) => ctx.t('core.archive.search.resultLine', {
    index: index + 1,
    chat: result.chatDisplayName || result.chatId,
    timestamp: result.timestamp.toISOString(),
    author: formatChatArchiveAuthor(result),
    snippet: snippet(result.bodyText)
  }));
  const more = results.length > lines.length
    ? `\n${ctx.t('core.archive.search.more', { count: results.length - lines.length })}`
    : '';
  return `${ctx.t('core.archive.search.resultsHeader', { query, count: results.length })}\n${lines.join('\n')}${more}`;
}

function archiveChoiceLabel(chat: ChatArchiveChatSummary, ctx: CommandContext): string {
  return ctx.t('core.archive.flow.archiveOption', {
    label: chatLabel(chat),
    count: chat.archivedMessageCount
  });
}

function archiveFlowCandidates(
  chats: ChatArchiveChatSummary[],
  ctx: CommandContext
) {
  const duplicateTitles = duplicateChatTitles(chats);
  return chats.map((chat) => ({
    chatId: chat.chatId,
    label: duplicateTitles.has(normalizeTitle(chatLabel(chat)))
      ? ctx.t('core.archive.flow.archiveOptionQualified', {
          label: chatLabel(chat),
          chatId: chat.chatId,
          count: chat.archivedMessageCount
        })
      : archiveChoiceLabel(chat, ctx)
  }));
}

function searchArchiveChoiceLabel(
  chat: ChatArchiveChatSummary,
  results: ChatArchiveSearchResult[],
  qualify: boolean,
  ctx: CommandContext
): string {
  return ctx.t(qualify
    ? 'core.archive.flow.searchArchiveOptionQualified'
    : 'core.archive.flow.searchArchiveOption', {
    label: chatLabel(chat),
    chatId: chat.chatId,
    count: results.length,
    snippet: snippet(results[0]?.bodyText ?? '')
  });
}

function duplicateChatTitles(chats: ChatArchiveChatSummary[]): Set<string> {
  return duplicateLabels(chats.map(chatLabel));
}

function duplicateLabels(labels: string[]): Set<string> {
  const counts = new Map<string, number>();
  for (const label of labels) {
    const title = normalizeTitle(label);
    counts.set(title, (counts.get(title) ?? 0) + 1);
  }
  return new Set([...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([title]) => title));
}

function chatLabel(chat: ChatArchiveChatSummary): string {
  return chat.chatDisplayName || chat.groupDisplayName || chat.chatId;
}

function archiveHumanTitles(chat: ChatArchiveChatSummary): string[] {
  return uniqueStrings([chat.chatDisplayName, chat.groupDisplayName]
    .filter((value): value is string => Boolean(value?.trim())));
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

function snippet(value: string): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  return normalized.length > 120 ? `${normalized.slice(0, 117)}...` : normalized;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}

function uniqueChats(chats: ChatArchiveChatSummary[]): ChatArchiveChatSummary[] {
  const seen = new Set<string>();
  return chats.filter((chat) => {
    if (seen.has(chat.chatId)) {
      return false;
    }
    seen.add(chat.chatId);
    return true;
  });
}
