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
  notice?: Pick<ChatArchiveNoticeService, 'sendForInvocation'> | undefined;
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
  router.register('chatarchive', '*', {
    ...ARCHIVE_COMMAND_META,
    assistant: {
      summary: 'Open the guided chat archive browser to download or search one or more readable conversations.',
      intentTags: ['archive', 'history', 'search', 'download', 'transcript', 'document', 'pdf', 'html'],
      argumentHints: [
        'Do not add arguments. The guided flow asks for scope, chats, download or search, and PDF, HTML, or both.'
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
  await services.notice?.sendForInvocation(ctx).catch(() => {
    logger.warn({ messageId: ctx.message.id }, 'Unable to queue the private chat archive notice');
  });
  const inventory = await readableArchiveInventory(ctx, services);
  if (inventory.chats.length === 0) {
    return { handled: true, text: ctx.t('core.archive.empty') };
  }
  return startChatArchiveFlow(services, {
    context: ctx,
    candidates: archiveFlowCandidates(inventory.chats, ctx),
    scopeChoices: inventory.scopeChoices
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
