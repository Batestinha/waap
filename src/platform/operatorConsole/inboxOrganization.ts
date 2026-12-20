import type { PrismaClient } from '@prisma/client';
import type { InboxAccountRead } from '../governance/units/crewInbox';
import type { BusinessLabel } from './crewInboxContract';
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
  const businessLabels: Record<string, BusinessLabel[]> = Object.create(null);
  const businessMemberships = new Map<string, Map<string, Set<string>>>();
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
    if (state.snapshot.businessLabels) {
      const labels = state.actions.flatMap(action => action.kind === 'list' && action.businessLabel
        ? [{ ...action.businessLabel, id: action.id }] : []);
      businessLabels[bindingId] = labels.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      const known = new Set(labels.map(label => label.id));
      const byChat = new Map<string, Set<string>>();
      for (const action of state.actions) {
        if (action.kind !== 'membership' || !action.member || !known.has(action.id)) continue;
        const address = normalizeOrganizationAddress(action.chatId);
        const ids = byChat.get(address) ?? new Set<string>();
        ids.add(action.id);
        byChat.set(address, ids);
      }
      businessMemberships.set(bindingId, byChat);
    }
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
      listsAvailable, businessLabels,
      lists: lists.sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key))
    },
    labels(chatId: string, aliases: string[]) {
      const addresses = [chatId, ...aliases].map(normalizeOrganizationAddress);
      return Object.fromEntries([...businessMemberships].flatMap(([bindingId, chats]) => {
        const ids = [...new Set(addresses.flatMap(address => [...(chats.get(address) ?? [])]))];
        return ids.length ? [[bindingId, ids]] : [];
      }));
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
