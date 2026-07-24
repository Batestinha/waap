import type { GroupManager } from '../../platform/governance/groups/groupManager';
import { logger } from '../../platform/logging/logger';
import type { TransportAdapter } from '../../platform/transport/transportTypes';

export type ChatArchiveReplayMode = 'policy' | 'allKnownNonEmptyChats' | 'knownPrivateChats';

export interface ChatArchiveReplayTarget {
  chatId: string;
  displayName?: string | undefined;
}

export async function replayTargetChatIds(
  groups: Pick<GroupManager, 'discover' | 'listGroups'>,
  transport: TransportAdapter,
  mode?: ChatArchiveReplayMode | undefined,
  chatId?: string | undefined,
  chatIds: string[] = []
): Promise<string[]> {
  return (await replayTargetChats(groups, transport, mode, chatId, chatIds)).map((target) => target.chatId);
}

export async function replayTargetChats(
  groups: Pick<GroupManager, 'discover' | 'listGroups'>,
  transport: TransportAdapter,
  mode?: ChatArchiveReplayMode | undefined,
  chatId?: string | undefined,
  chatIds: string[] = []
): Promise<ChatArchiveReplayTarget[]> {
  const requested = uniqueRuntimeChatIds([chatId, ...chatIds]);
  if (requested.length > 0) {
    return requested.map((requestedChatId) => ({ chatId: requestedChatId }));
  }

  if (mode === 'allKnownNonEmptyChats') {
    const [discoveredGroups, knownChats, knownContacts] = await Promise.all([
      groups.discover(transport),
      knownArchiveChats(transport),
      knownContactChatIds(transport)
    ]);
    const hasPrivateKnownChats = knownChats.some((chat) => isPrivateRuntimeChatId(chat.chatId));
    return uniqueRuntimeChatTargets([
      ...discoveredGroups.map((group) => ({
        chatId: group.chatId,
        ...(group.displayName ? { displayName: group.displayName } : {})
      })),
      ...knownChats.map((chat) => ({
        chatId: chat.chatId,
        ...(chat.displayName ? { displayName: chat.displayName } : {})
      })),
      ...(hasPrivateKnownChats ? [] : knownContacts)
    ]);
  }

  if (mode === 'knownPrivateChats') {
    return uniqueRuntimeChatTargets(await knownContactChatIds(transport));
  }

  const listed = await groups.listGroups('ENROLLED');
  if (!listed.ok) {
    throw httpError(400, `Unable to list enrolled archive groups for filter "${listed.filter}".`);
  }
  return uniqueRuntimeChatTargets(listed.groups.map((group) => ({
    chatId: group.chatId,
    ...(group.displayName ? { displayName: group.displayName } : {})
  })));
}

export function uniqueRuntimeChatIds(values: Array<string | undefined>): string[] {
  return [...new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))];
}

export function uniqueRuntimeChatTargets(values: ChatArchiveReplayTarget[]): ChatArchiveReplayTarget[] {
  const targetsByChatId = new Map<string, ChatArchiveReplayTarget>();
  for (const value of values) {
    const chatId = value.chatId.trim();
    if (!chatId) {
      continue;
    }
    const displayName = cleanDisplayName(value.displayName);
    const existing = targetsByChatId.get(chatId);
    if (!existing) {
      targetsByChatId.set(chatId, {
        chatId,
        ...(displayName ? { displayName } : {})
      });
      continue;
    }
    if (displayName && !existing.displayName) {
      targetsByChatId.set(chatId, { ...existing, displayName });
    }
  }
  return [...targetsByChatId.values()];
}

function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  const error = new Error(message) as Error & { statusCode: number };
  error.statusCode = statusCode;
  return error;
}

async function knownArchiveChats(transport: TransportAdapter) {
  if (!transport.getKnownChats) {
    return [];
  }
  try {
    return await transport.getKnownChats();
  } catch (error) {
    logger.warn({ error }, 'Unable to list known WhatsApp chats for archive replay; continuing with discovered groups');
    return [];
  }
}

async function knownContactChatIds(transport: TransportAdapter): Promise<ChatArchiveReplayTarget[]> {
  try {
    return (await transport.getKnownContacts())
      .flatMap((contact) => privateContactChatIdAliases(contact.wid)
        .map((alias) => ({
          chatId: alias,
          ...(contact.displayName ? { displayName: contact.displayName } : {})
        })));
  } catch (error) {
    logger.warn({ error }, 'Unable to list known WhatsApp contacts for archive replay fallback');
    return [];
  }
}

function privateContactChatIdAliases(chatId: string): string[] {
  const value = chatId.trim();
  if (!isPrivateRuntimeChatId(value)) {
    return [];
  }
  if (value.toLowerCase().endsWith('@s.whatsapp.net')) {
    return [value, `${value.slice(0, -'@s.whatsapp.net'.length)}@c.us`];
  }
  return [value];
}

function isPrivateRuntimeChatId(chatId: string): boolean {
  const value = chatId.trim();
  return Boolean(value) && !value.toLowerCase().endsWith('@g.us');
}

function cleanDisplayName(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
