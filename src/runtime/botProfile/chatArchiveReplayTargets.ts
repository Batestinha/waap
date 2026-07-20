import type { GroupManager } from '../../platform/governance/groups/groupManager';
import { logger } from '../../platform/logging/logger';
import type { TransportAdapter } from '../../platform/transport/transportTypes';

export type ChatArchiveReplayMode = 'policy' | 'allKnownNonEmptyChats';

export async function replayTargetChatIds(
  groups: Pick<GroupManager, 'discover' | 'listGroups'>,
  transport: TransportAdapter,
  mode?: ChatArchiveReplayMode | undefined,
  chatId?: string | undefined,
  chatIds: string[] = []
): Promise<string[]> {
  const requested = uniqueRuntimeChatIds([chatId, ...chatIds]);
  if (requested.length > 0) {
    return requested;
  }

  if (mode === 'allKnownNonEmptyChats') {
    const [discoveredGroups, knownChats, knownContacts] = await Promise.all([
      groups.discover(transport),
      knownArchiveChats(transport),
      knownContactChatIds(transport)
    ]);
    const hasPrivateKnownChats = knownChats.some((chat) => isPrivateRuntimeChatId(chat.chatId));
    return uniqueRuntimeChatIds([
      ...discoveredGroups.map((group) => group.chatId),
      ...knownChats.map((chat) => chat.chatId),
      ...(hasPrivateKnownChats ? [] : knownContacts)
    ]);
  }

  const listed = await groups.listGroups('ENROLLED');
  if (!listed.ok) {
    throw httpError(400, `Unable to list enrolled archive groups for filter "${listed.filter}".`);
  }
  return uniqueRuntimeChatIds(listed.groups.map((group) => group.chatId));
}

export function uniqueRuntimeChatIds(values: Array<string | undefined>): string[] {
  return [...new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))];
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

async function knownContactChatIds(transport: TransportAdapter): Promise<string[]> {
  try {
    return (await transport.getKnownContacts())
      .flatMap((contact) => privateContactChatIdAliases(contact.wid));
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
