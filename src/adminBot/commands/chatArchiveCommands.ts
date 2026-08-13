import type { AppConfig } from '../../platform/config/runtimeConfig';
import type { RuntimeConfigService } from '../../platform/config/configModel';
import { formatChatArchiveAuthor } from '../../platform/chatArchive';
import type {
  ChatArchiveAccessService,
  ChatArchiveExportFormat,
  ChatArchiveExportService,
  ChatArchiveGroupContext,
  ChatArchivePolicy,
  ChatArchiveReplayResult,
  ChatArchiveService,
  ChatArchiveChatSummary
} from '../../platform/chatArchive';
import type { CommandContext, CommandRouter } from '../router/commandRouter';

export interface ChatArchiveCommandServices {
  archive: ChatArchiveService;
  access: ChatArchiveAccessService;
  exporter: ChatArchiveExportService;
  runtimeConfig: RuntimeConfigService;
  config: AppConfig;
}

const ARCHIVE_COMMAND_META = {
  plane: 'system' as const,
  interaction: 'either_same_chat' as const,
  mutation: 'none' as const,
  auditAction: 'chat.archive'
};

export function registerChatArchiveCommands(router: CommandRouter, services: ChatArchiveCommandServices): void {
  router.register('archive', 'chats', {
    ...ARCHIVE_COMMAND_META,
    help: {
      familyKey: 'core.help.family.chatArchive',
      descriptionKey: 'core.help.description.archiveChats',
      usage: '/archive chats'
    }
  }, async (ctx) => archiveChats(ctx, services));

  router.register('archive', 'search', {
    ...ARCHIVE_COMMAND_META,
    help: {
      familyKey: 'core.help.family.chatArchive',
      descriptionKey: 'core.help.description.archiveSearch',
      usage: '/archive search [--chat chatName] query'
    }
  }, async (ctx) => archiveSearch(ctx, services));

  router.register('archive', 'export', {
    ...ARCHIVE_COMMAND_META,
    mutation: 'cache',
    assistant: {
      summary: 'Export one archived chat in one format and send the document to the invoking chat. In a group, omit --chat because the source and destination are both that group. Use a private chat to select another readable archive. For multiple formats, execute one command per format together in the same tool-call turn.',
      intentTags: ['archive', 'history', 'export', 'transcript', 'document', 'pdf', 'html', 'txt', 'json'],
      argumentHints: [
        '[--chat <chat name or ID>; private chat only, omit in groups]',
        '[--format <pdf|html|txt|json>; one format per command]',
        '[--since YYYY-MM-DD]',
        '[--until YYYY-MM-DD]',
        'For multiple formats, issue every /archive export invocation together in one tool-call turn.'
      ],
      examples: [
        '/archive export --format html',
        '/archive export --chat "Launch Group" --format pdf'
      ],
      executable: true,
      requiresConfirmation: false
    },
    help: {
      familyKey: 'core.help.family.chatArchive',
      descriptionKey: 'core.help.description.archiveExport',
      usage: '/archive export [--chat chatName] [--format pdf|html|txt|json] [--since YYYY-MM-DD] [--until YYYY-MM-DD]'
    }
  }, async (ctx) => archiveExport(ctx, services));

  router.register('history', 'fetch', {
    ...ARCHIVE_COMMAND_META,
    mutation: 'cache',
    help: {
      familyKey: 'core.help.family.chatArchive',
      descriptionKey: 'core.help.description.historyFetch',
      usage: '/history fetch [groupId-or-display-name] [--limit 500] [--since YYYY-MM-DD] [--until YYYY-MM-DD]'
    }
  }, async (ctx) => historyFetch(ctx, services));
}

async function archiveChats(ctx: CommandContext, services: ChatArchiveCommandServices) {
  const policy = await services.runtimeConfig.chatArchivePolicy(services.config);
  const chats = await readableChats(ctx, services, policy);
  const lines = chats.slice(0, 30).map((chat) => chatLine(chat, ctx));
  const text = lines.length > 0
    ? `${ctx.t('core.archive.chats.header')}\n${lines.join('\n')}`
    : ctx.t('core.archive.chats.empty');
  return { handled: true, text };
}

async function archiveSearch(ctx: CommandContext, services: ChatArchiveCommandServices) {
  const parsed = parseArchiveArgs(ctx.command.args);
  const query = parsed.rest.join(' ').trim();
  if (!query) {
    return { handled: true, text: ctx.t('core.archive.search.usage') };
  }

  try {
    const policy = await services.runtimeConfig.chatArchivePolicy(services.config);
    const chat = parsed.flags.chat || ctx.message.context === 'group'
      ? await resolveReadableChat(parsed.flags.chat, ctx, services, policy)
      : undefined;
    const readable = chat
      ? undefined
      : await services.access.readableChatsForActor(actorWid(ctx), policy);
    const results = await services.archive.search({
      query,
      ...(chat ? { chatIds: [chat.chatId] } : readable?.kind === 'some' ? { chatIds: readable.chatIds } : {}),
      ...(parsed.flags.since ? { since: parseDate(parsed.flags.since, 'since', ctx) } : {}),
      ...(parsed.flags.until ? { until: parseDate(parsed.flags.until, 'until', ctx) } : {}),
      limit: 5
    });
    const text = results.length > 0
      ? results.map((result, index) => `${index + 1}. ${result.chatDisplayName || result.chatId} ${result.timestamp.toISOString()} ${formatChatArchiveAuthor(result)}: ${snippet(result.bodyText)}`).join('\n')
      : ctx.t('core.archive.search.noMatches');
    return { handled: true, text };
  } catch (error) {
    return { handled: true, text: archiveCommandError(error) };
  }
}

async function archiveExport(ctx: CommandContext, services: ChatArchiveCommandServices) {
  try {
    const parsed = parseArchiveArgs(ctx.command.args);
    const policy = await services.runtimeConfig.chatArchivePolicy(services.config);
    const chat = await resolveReadableChat(parsed.flags.chat, ctx, services, policy);
    const format = parseFormat(parsed.flags.format, ctx);
    const document = await services.exporter.exportChat({
      actorWid: actorWid(ctx),
      chatId: chat.chatId,
      policy,
      format,
      ...(parsed.flags.since ? { since: parseDate(parsed.flags.since, 'since', ctx) } : {}),
      ...(parsed.flags.until ? { until: parseDate(parsed.flags.until, 'until', ctx) } : {})
    });
    await ctx.transport.sendDocument(ctx.message.chatId, {
      filename: document.filename,
      mimeType: document.mimeType,
      buffer: document.buffer
    });
    return { handled: true, text: ctx.t('core.archive.export.sent', {
      filename: document.filename,
      count: document.messageCount
    }) };
  } catch (error) {
    return { handled: true, text: archiveCommandError(error) };
  }
}

async function historyFetch(ctx: CommandContext, services: ChatArchiveCommandServices) {
  try {
    const parsed = parseArchiveArgs(ctx.command.args);
    const selector = parsed.rest.join(' ').trim();
    const policy = await services.runtimeConfig.chatArchivePolicy(services.config);
    const target = await resolveHistoryFetchTarget(selector || undefined, ctx, services);
    if (target.enrollmentStatus && target.enrollmentStatus !== 'ENROLLED') {
      throw new Error(ctx.t('core.archive.history.enrolledOnly'));
    }
    if (!(await services.access.canReadChat(actorWid(ctx), target.chatId, policy))) {
      throw new Error(ctx.t('core.archive.history.notAllowed'));
    }

    const fetchPolicy = historyFetchReplayPolicy(policy, target, ctx);
    const result = await services.archive.replayChatHistoryIfEligible(ctx.transport, target.chatId, fetchPolicy, {
      ...(parsed.flags.limit ? { limit: parsePositiveInt(parsed.flags.limit, 'limit', ctx) } : {}),
      ...(parsed.flags.since ? { since: parseDate(parsed.flags.since, 'since', ctx) } : {}),
      ...(parsed.flags.until ? { until: parseDate(parsed.flags.until, 'until', ctx) } : {})
    });
    return { handled: true, text: historyFetchSummary(target, result, ctx) };
  } catch (error) {
    return { handled: true, text: archiveCommandError(error) };
  }
}

async function readableChats(
  ctx: CommandContext,
  services: ChatArchiveCommandServices,
  policy: ChatArchivePolicy
): Promise<ChatArchiveChatSummary[]> {
  const readable = await services.access.readableChatsForActor(actorWid(ctx), policy);
  if (ctx.message.context === 'group') {
    if (readable.kind === 'some' && !readable.chatIds.includes(ctx.message.chatId)) {
      return [];
    }
    return services.archive.listChats({ chatIds: [ctx.message.chatId] });
  }
  return services.archive.listChats(readable.kind === 'some' ? { chatIds: readable.chatIds } : {});
}

async function resolveReadableChat(
  selector: string | undefined,
  ctx: CommandContext,
  services: ChatArchiveCommandServices,
  policy: ChatArchivePolicy
): Promise<ChatArchiveChatSummary> {
  const chats = await readableChats(ctx, services, policy);
  if (ctx.message.context === 'group') {
    const current = chats.find((chat) => chat.chatId === ctx.message.chatId);
    if (!current) {
      throw new Error(ctx.t('core.archive.error.currentGroupUnavailable'));
    }
    if (selector && !selectorExactlyMatches(selector, chatMatchNames(current))) {
      throw new Error(ctx.t('core.archive.error.groupTargetMismatch'));
    }
    return current;
  }
  if (!selector && chats.length === 1) {
    return chats[0]!;
  }
  if (!selector) {
    throw new Error(ctx.t('core.archive.error.chooseChat'));
  }
  const normalized = selector.trim().toLowerCase();
  const matches = chats.filter((chat) => chatMatchNames(chat).some((name) => name.toLowerCase() === normalized));
  if (matches.length === 1) {
    return matches[0]!;
  }
  const partialMatches = chats.filter((chat) => chatMatchNames(chat).some((name) => name.toLowerCase().includes(normalized)));
  if (partialMatches.length === 1) {
    return partialMatches[0]!;
  }
  throw new Error(matches.length + partialMatches.length > 1
    ? ctx.t('core.archive.error.multipleChats')
    : ctx.t('core.archive.error.noReadableChat'));
}

async function resolveHistoryFetchTarget(
  selector: string | undefined,
  ctx: CommandContext,
  services: ChatArchiveCommandServices
): Promise<ChatArchiveGroupContext> {
  if (ctx.message.context === 'group') {
    const current = await services.archive.resolveGroupContext(ctx.message.chatId);
    if (!current) {
      throw new Error(ctx.t('core.archive.error.unknownCurrentGroup'));
    }
    if (selector && !selectorExactlyMatches(selector, historyFetchMatchNames(current))) {
      throw new Error(ctx.t('core.archive.error.groupTargetMismatch'));
    }
    return current;
  }
  if (!selector) {
    throw new Error(ctx.t('core.archive.history.usageFetch'));
  }
  const exactGroup = await services.archive.resolveGroupContext(selector);
  if (exactGroup) {
    return exactGroup;
  }
  const groups = await services.archive.listGroupContexts();
  const normalized = selector.trim().toLowerCase();
  const exactMatches = groups.filter((group) => historyFetchMatchNames(group).some((name) => name.toLowerCase() === normalized));
  if (exactMatches.length === 1) {
    return exactMatches[0]!;
  }
  const partialMatches = groups.filter((group) => historyFetchMatchNames(group).some((name) => name.toLowerCase().includes(normalized)));
  if (partialMatches.length === 1) {
    return partialMatches[0]!;
  }
  throw new Error(exactMatches.length + partialMatches.length > 1
    ? ctx.t('core.archive.history.multipleGroups')
    : ctx.t('core.archive.history.noGroup'));
}

function historyFetchReplayPolicy(
  policy: ChatArchivePolicy,
  target: ChatArchiveGroupContext,
  ctx: CommandContext
): ChatArchivePolicy {
  if (policy.historyFetchAllArchivedGroups === true) {
    return {
      ...policy,
      archiveAllManagedGroups: true
    };
  }
  const enabledScopeIds = target.scopeIds.filter((scopeId) => policy.scopePolicies?.[scopeId]?.historyFetchEnabled === true);
  if (enabledScopeIds.length === 0) {
    throw new Error(ctx.t('core.archive.history.disabled'));
  }
  return {
    ...policy,
    archiveAllManagedGroups: false,
    scopeIds: uniqueStrings(enabledScopeIds)
  };
}

function parseArchiveArgs(args: string[]): { flags: Record<string, string>; rest: string[] } {
  const flags: Record<string, string> = {};
  const rest: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!arg.startsWith('--')) {
      rest.push(arg);
      continue;
    }
    const equalsIndex = arg.indexOf('=');
    const rawKey = equalsIndex >= 0 ? arg.slice(2, equalsIndex) : arg.slice(2);
    const inlineValue = equalsIndex >= 0 ? arg.slice(equalsIndex + 1) : undefined;
    const key = rawKey?.trim();
    if (!key) continue;
    if (inlineValue !== undefined) {
      flags[key] = inlineValue;
      continue;
    }
    const next = args[index + 1];
    if (next && !next.startsWith('--')) {
      flags[key] = next;
      index += 1;
    } else {
      flags[key] = 'true';
    }
  }
  return { flags, rest };
}

function parseFormat(value: string | undefined, ctx: CommandContext): ChatArchiveExportFormat {
  if (!value) return 'pdf';
  if (value === 'html' || value === 'txt' || value === 'json' || value === 'pdf') return value;
  throw new Error(ctx.t('core.archive.error.invalidFormat'));
}

function parseDate(value: string, label: string, ctx: CommandContext): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(ctx.t('core.archive.error.invalidDate', { label, value }));
  }
  if (label === 'until' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return new Date(date.getTime() + 24 * 60 * 60 * 1000);
  }
  return date;
}

function actorWid(ctx: CommandContext): string {
  return ctx.actor?.wid ?? ctx.message.senderWid;
}

function chatLine(chat: ChatArchiveChatSummary, ctx: CommandContext): string {
  const label = chat.chatDisplayName || chat.groupDisplayName || chat.chatId;
  const community = chat.communityDisplayName
    ? ctx.t('core.archive.chats.communitySuffix', { community: chat.communityDisplayName })
    : '';
  const retired = chat.retired ? ctx.t('core.archive.chats.retiredSuffix') : '';
  return ctx.t('core.archive.chats.line', {
    label,
    chatId: chat.chatId,
    count: chat.archivedMessageCount,
    community,
    retired
  });
}

function chatMatchNames(chat: ChatArchiveChatSummary): string[] {
  return [chat.chatId, chat.chatDisplayName, chat.groupDisplayName]
    .filter((value): value is string => Boolean(value));
}

function historyFetchMatchNames(group: ChatArchiveGroupContext): string[] {
  return [group.chatId, group.groupId, group.displayName]
    .filter((value): value is string => Boolean(value));
}

function selectorExactlyMatches(selector: string, names: string[]): boolean {
  const normalized = selector.trim().toLowerCase();
  return names.some((name) => name.toLowerCase() === normalized);
}

function historyFetchSummary(
  target: ChatArchiveGroupContext,
  result: ChatArchiveReplayResult,
  ctx: CommandContext
): string {
  const label = target.displayName || target.chatId;
  const skippedReasons = Object.entries(result.skippedReasons)
    .filter(([, count]) => Number(count) > 0)
    .map(([reason, count]) => `${reason}=${count}`)
    .join(', ');
  const skipped = skippedReasons ? ctx.t('core.archive.history.skippedReasons', { reasons: skippedReasons }) : '';
  const preparationErrors = result.historyPreparation?.historyBundles?.errors?.filter(Boolean) ?? [];
  const preparation = preparationErrors.length > 0
    ? ctx.t('core.archive.history.preparationErrors', { errors: preparationErrors.join('; ') })
    : '';
  return ctx.t('core.archive.history.summary', {
    label,
    fetched: result.fetched,
    considered: result.considered,
    archived: result.archived,
    skipped: result.skipped,
    skippedReasons: skipped,
    preparationErrors: preparation
  });
}

function snippet(value: string): string {
  return value.length > 180 ? `${value.slice(0, 177)}...` : value;
}

function archiveCommandError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parsePositiveInt(value: string, label: string, ctx: CommandContext): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(ctx.t('core.archive.error.positiveInteger', { label }));
  }
  return parsed;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}
