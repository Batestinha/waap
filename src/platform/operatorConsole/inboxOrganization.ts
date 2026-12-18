import type { PrismaClient } from '@prisma/client';
import type { InboxAccountRead } from '../governance/units/crewInbox';
import { normalizeOrganizationAddress, readChatOrganization } from '../chatState/chatOrganizationStore';

export class InboxContactBlocks {
  private readonly blocks = new Map<string, { blocked: boolean | undefined; startedAt: number }>();

  observeContact(bindingId: string, chatId: string, blocked: boolean | undefined, startedAt: number) {
    const key = JSON.stringify([bindingId, normalizeOrganizationAddress(chatId)]);
    if ((this.blocks.get(key)?.startedAt ?? 0) > startedAt) return;
    this.blocks.delete(key);
    this.blocks.set(key, { blocked, startedAt });
    if (this.blocks.size > 512) this.blocks.delete(this.blocks.keys().next().value!);
  }

  blocked(bindingId: string, addresses: readonly string[]): boolean | undefined {
    return addresses.flatMap(address => {
      const row = this.blocks.get(JSON.stringify([bindingId, address]));
      return row ? [row] : [];
    }).sort((a, b) => b.startedAt - a.startedAt)[0]?.blocked;
  }
}

/** One local read for the crew, independent of how many chats it has. */
export async function readInboxOrganization(db: PrismaClient, blocks: InboxContactBlocks, bindingIds: string[], listKey?: string) {
  const favorites = new Map<string, Set<string>>();
  const lists: Array<{ key: string; name: string; bindingId: string }> = [];
  let listsAvailable = false;
  let selectedMembers: Set<string> | undefined;
  for (const { runtimeBindingId: bindingId, collection, state } of await readChatOrganization(db, bindingIds)) {
    if (collection === 'favorites') {
      const action = state.actions.find(value => value.kind === 'favorites');
      if (action || state.snapshot) favorites.set(bindingId, new Set(action?.chats.map(normalizeOrganizationAddress)));
      continue;
    }
    if (!state.snapshot) continue;
    listsAvailable = true;
    for (const action of state.actions) {
      if (action.kind !== 'list' || action.name === null) continue;
      const key = JSON.stringify([bindingId, action.id]);
      lists.push({ key, name: action.name, bindingId });
      if (key === listKey) {
        selectedMembers = new Set(state.actions.flatMap(member =>
          member.kind === 'membership' && member.id === action.id && member.member ? [normalizeOrganizationAddress(member.chatId)] : []));
      }
    }
  }
  return {
    summary: {
      favouritesAvailable: favorites.size > 0,
      listsAvailable,
      lists: lists.sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key))
    },
    match(read: InboxAccountRead) {
      const addresses = [read.chatId, ...read.aliases].map(normalizeOrganizationAddress);
      const favorite = favorites.get(read.bindingId);
      const blocked = blocks.blocked(read.bindingId, addresses);
      return {
        ...(blocked !== undefined ? { blocked } : {}),
        ...(favorite ? { favourite: addresses.some(address => favorite.has(address)) } : {}),
        ...(listKey && selectedMembers && addresses.some(address => selectedMembers?.has(address)) ? { listKeys: [listKey] } : {})
      };
    }
  };
}
