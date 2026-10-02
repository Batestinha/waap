import type { GroupManager } from '../../platform/governance/groups/groupManager';
import type { IdentityAddressService } from '../../platform/identity/identityAddressService';
import { logger } from '../../platform/logging/logger';
import type { TransportAdapter } from '../../platform/transport/transportTypes';

const PRIVATE_REPLAY_TARGET_RESOLUTION_CONCURRENCY = 4;

export type ChatArchiveReplayMode = 'policy' | 'allKnownNonEmptyChats' | 'knownPrivateChats';

export interface ChatArchiveReplayTarget {
  chatId: string;
  displayName?: string | undefined;
}

export async function replayTargetChatIds(
  groups: Pick<GroupManager, 'discover' | 'listGroups'>,
  transport: TransportAdapter,
  identityAddresses: Pick<IdentityAddressService, 'resolve'>,
  mode?: ChatArchiveReplayMode | undefined,
  chatId?: string | undefined,
  chatIds: string[] = []
): Promise<string[]> {
  return (await replayTargetChats(groups, transport, identityAddresses, mode, chatId, chatIds))
    .map((target) => target.chatId);
}

export async function replayTargetChats(
  groups: Pick<GroupManager, 'discover' | 'listGroups'>,
  transport: TransportAdapter,
  identityAddresses: Pick<IdentityAddressService, 'resolve'>,
  mode?: ChatArchiveReplayMode | undefined,
  chatId?: string | undefined,
  chatIds: string[] = []
): Promise<ChatArchiveReplayTarget[]> {
  const requested = uniqueRuntimeChatIds([chatId, ...chatIds]);
  if (requested.length > 0) {
    return resolvePrivateReplayTargets(
      requested.map((requestedChatId) => ({ chatId: requestedChatId })),
      identityAddresses
    );
  }

  if (mode === 'allKnownNonEmptyChats') {
    const [discoveredGroups, knownChats] = await Promise.all([
      groups.discover(transport),
      knownArchiveChats(transport)
    ]);
    const hasPrivateKnownChats = knownChats.some((chat) => isPrivateRuntimeChatId(chat.chatId));
    const knownContacts = hasPrivateKnownChats
      ? []
      : await knownContactChatIds(transport, identityAddresses);
    const discoveredAndKnownChats = await resolvePrivateReplayTargets([
      ...discoveredGroups.map((group) => ({
        chatId: group.chatId,
        ...(group.displayName ? { displayName: group.displayName } : {})
      })),
      ...knownChats.map((chat) => ({
        chatId: chat.chatId,
        ...(chat.displayName ? { displayName: chat.displayName } : {})
      }))
    ], identityAddresses);
    return uniqueRuntimeChatTargets([...discoveredAndKnownChats, ...knownContacts]);
  }

  if (mode === 'knownPrivateChats') {
    return uniqueRuntimeChatTargets(await knownContactChatIds(transport, identityAddresses));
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

async function knownContactChatIds(
  transport: TransportAdapter,
  identityAddresses: Pick<IdentityAddressService, 'resolve'>
): Promise<ChatArchiveReplayTarget[]> {
  try {
    return resolvePrivateReplayTargets(
      (await transport.getKnownContacts())
        .filter((contact) => isPrivateRuntimeChatId(contact.wid))
        .map((contact) => ({
          chatId: contact.wid,
          ...(contact.displayName ? { displayName: contact.displayName } : {})
        })),
      identityAddresses
    );
  } catch (error) {
    logger.warn({ error }, 'Unable to list known WhatsApp contacts for archive replay fallback');
    return [];
  }
}

async function resolvePrivateReplayTargets(
  targets: ChatArchiveReplayTarget[],
  identityAddresses: Pick<IdentityAddressService, 'resolve'>
): Promise<ChatArchiveReplayTarget[]> {
  const resolved: ChatArchiveReplayTarget[] = [];
  for (let offset = 0; offset < targets.length; offset += PRIVATE_REPLAY_TARGET_RESOLUTION_CONCURRENCY) {
    const batch = targets.slice(offset, offset + PRIVATE_REPLAY_TARGET_RESOLUTION_CONCURRENCY);
    resolved.push(...await Promise.all(batch.map(async (target) => {
      const chatId = target.chatId.trim();
      if (!isPrivateRuntimeChatId(chatId)) {
        return { ...target, chatId };
      }
      return {
        ...target,
        chatId: (await identityAddresses.resolve(chatId)).deliveryChatId
      };
    })));
  }
  return resolved;
}

function isPrivateRuntimeChatId(chatId: string): boolean {
  const value = chatId.trim();
  return Boolean(value) && !value.toLowerCase().endsWith('@g.us');
}

function cleanDisplayName(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
