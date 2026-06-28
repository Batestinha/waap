import type { AppConfig } from '../../platform/config/runtimeConfig';
import type { RuntimeConfigService } from '../../platform/config/configModel';
import type {
  ChatArchiveAccessService,
  ChatArchiveExportFormat,
  ChatArchiveExportService,
  ChatArchivePolicy,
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
    help: {
      familyKey: 'core.help.family.chatArchive',
      descriptionKey: 'core.help.description.archiveExport',
      usage: '/archive export --chat chatName [--format html|txt|json] [--since YYYY-MM-DD] [--until YYYY-MM-DD]'
    }
  }, async (ctx) => archiveExport(ctx, services));
}

async function archiveChats(ctx: CommandContext, services: ChatArchiveCommandServices) {
  const policy = await services.runtimeConfig.chatArchivePolicy(services.config);
  const chats = await readableChats(ctx, services, policy);
  const lines = chats.slice(0, 30).map((chat) => chatLine(chat));
  const text = lines.length > 0
    ? `Archived chats you can read:\n${lines.join('\n')}`
    : 'No archived chats are available to you.';
  return privateArchiveResponse(ctx, text);
}

async function archiveSearch(ctx: CommandContext, services: ChatArchiveCommandServices) {
  const parsed = parseArchiveArgs(ctx.command.args);
  const query = parsed.rest.join(' ').trim();
  if (!query) {
    return { handled: true, text: 'Usage: /archive search [--chat chatName] query' };
  }

  try {
    const policy = await services.runtimeConfig.chatArchivePolicy(services.config);
    const readable = await services.access.readableChatsForActor(actorWid(ctx), policy);
    const chat = parsed.flags.chat
      ? await resolveReadableChat(parsed.flags.chat, ctx, services, policy)
      : undefined;
    const results = await services.archive.search({
      query,
      ...(chat ? { chatIds: [chat.chatId] } : readable.kind === 'some' ? { chatIds: readable.chatIds } : {}),
      ...(parsed.flags.since ? { since: parseDate(parsed.flags.since, 'since') } : {}),
      ...(parsed.flags.until ? { until: parseDate(parsed.flags.until, 'until') } : {}),
      limit: 5
    });
    const text = results.length > 0
      ? results.map((result, index) => `${index + 1}. ${result.chatDisplayName || result.chatId} ${result.timestamp.toISOString()} ${result.authorWid || 'unknown'}: ${snippet(result.bodyText)}`).join('\n')
      : 'No archived messages matched that search.';
    return privateArchiveResponse(ctx, text);
  } catch (error) {
    return privateArchiveResponse(ctx, archiveCommandError(error));
  }
}

async function archiveExport(ctx: CommandContext, services: ChatArchiveCommandServices) {
  try {
    const parsed = parseArchiveArgs(ctx.command.args);
    const policy = await services.runtimeConfig.chatArchivePolicy(services.config);
    const chat = await resolveReadableChat(parsed.flags.chat, ctx, services, policy);
    const format = parseFormat(parsed.flags.format);
    const document = await services.exporter.exportChat({
      actorWid: actorWid(ctx),
      chatId: chat.chatId,
      policy,
      format,
      ...(parsed.flags.since ? { since: parseDate(parsed.flags.since, 'since') } : {}),
      ...(parsed.flags.until ? { until: parseDate(parsed.flags.until, 'until') } : {}),
      ...(process.env.OPERATOR_CONSOLE_PUBLIC_ORIGIN ? { mediaBaseUrl: process.env.OPERATOR_CONSOLE_PUBLIC_ORIGIN } : {})
    });
    await ctx.transport.sendDocument(privateChatId(ctx), {
      filename: document.filename,
      mimeType: document.mimeType,
      buffer: document.buffer
    });
    return privateArchiveResponse(ctx, `Sent ${document.filename} (${document.messageCount} archived messages).`);
  } catch (error) {
    return privateArchiveResponse(ctx, archiveCommandError(error));
  }
}

async function readableChats(
  ctx: CommandContext,
  services: ChatArchiveCommandServices,
  policy: ChatArchivePolicy
): Promise<ChatArchiveChatSummary[]> {
  const readable = await services.access.readableChatsForActor(actorWid(ctx), policy);
  return services.archive.listChats(readable.kind === 'some' ? { chatIds: readable.chatIds } : {});
}

async function resolveReadableChat(
  selector: string | undefined,
  ctx: CommandContext,
  services: ChatArchiveCommandServices,
  policy: ChatArchivePolicy
): Promise<ChatArchiveChatSummary> {
  const chats = await readableChats(ctx, services, policy);
  if (!selector && ctx.message.context === 'group') {
    const current = chats.find((chat) => chat.chatId === ctx.message.chatId);
    if (current) return current;
  }
  if (!selector && chats.length === 1) {
    return chats[0]!;
  }
  if (!selector) {
    throw new Error('Choose a chat with --chat. Use /archive chats to list available archived chats.');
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
    ? 'More than one archived chat matched. Use the exact chat id from /archive chats.'
    : 'No readable archived chat matched that name. Use /archive chats to list available archived chats.');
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

function parseFormat(value: string | undefined): ChatArchiveExportFormat {
  if (!value) return 'html';
  if (value === 'html' || value === 'txt' || value === 'json') return value;
  throw new Error('Format must be html, txt, or json.');
}

function parseDate(value: string, label: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid ${label} date: ${value}`);
  }
  if (label === 'until' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return new Date(date.getTime() + 24 * 60 * 60 * 1000);
  }
  return date;
}

function actorWid(ctx: CommandContext): string {
  return ctx.actor?.wid ?? ctx.message.senderWid;
}

function privateChatId(ctx: CommandContext): string {
  return ctx.message.context === 'group' ? actorWid(ctx) : ctx.message.chatId;
}

async function privateArchiveResponse(ctx: CommandContext, text: string) {
  if (ctx.message.context === 'group') {
    await ctx.transport.sendText(privateChatId(ctx), text);
    return { handled: true, text: 'I sent the archive response privately.' };
  }
  return { handled: true, text };
}

function chatLine(chat: ChatArchiveChatSummary): string {
  const label = chat.chatDisplayName || chat.groupDisplayName || chat.chatId;
  const community = chat.communityDisplayName ? ` community=${chat.communityDisplayName}` : '';
  const retired = chat.retired ? ' retired' : '';
  return `${label} (${chat.chatId}) messages=${chat.archivedMessageCount}${community}${retired}`;
}

function chatMatchNames(chat: ChatArchiveChatSummary): string[] {
  return [chat.chatId, chat.chatDisplayName, chat.groupDisplayName]
    .filter((value): value is string => Boolean(value));
}

function snippet(value: string): string {
  return value.length > 180 ? `${value.slice(0, 177)}...` : value;
}

function archiveCommandError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
