import { z } from 'zod';
import type { InboxAccountRead } from '../governance/units/crewInbox';

const chats = z.array(z.string().max(200)).max(20_000);
const snapshot = z.object({
  version: z.string().regex(/^\d{1,20}$/),
  favorites: chats.optional(),
  lists: z.array(z.object({ id: z.string().max(200), name: z.string().max(200), chats })).max(100).optional()
});

const normalize = (address: string) => address.replace(/@c\.us$/u, '@s.whatsapp.net');

interface AccountOrganization {
  favouriteObservedAt?: number;
  listObservedAt?: number;
  favoriteVersion?: bigint;
  favourites?: Set<string>;
  listVersion?: bigint;
  lists?: Array<{ key: string; name: string; bindingId: string; chats: Set<string> }>;
}

/** Snapshots come from explicit, paced Settings operations. Inbox reads use process memory only. */
export class InboxOrganizationCache {
  private readonly accounts = new Map<string, AccountOrganization>();
  private readonly blocks = new Map<string, { blocked: boolean | undefined; startedAt: number }>();

  observeContact(bindingId: string, chatId: string, blocked: boolean | undefined, startedAt: number) {
    const key = JSON.stringify([bindingId, normalize(chatId)]);
    if ((this.blocks.get(key)?.startedAt ?? 0) > startedAt) return;
    this.blocks.delete(key);
    this.blocks.set(key, { blocked, startedAt });
    if (this.blocks.size > 512) this.blocks.delete(this.blocks.keys().next().value!);
  }

  observe(bindingId: string, value: unknown, startedAt: number) {
    const parsed = snapshot.safeParse(value);
    if (!parsed.success) return false;
    const { favorites, lists } = parsed.data;
    const version = BigInt(parsed.data.version);
    const account = this.accounts.get(bindingId) ?? {};
    if (favorites && startedAt >= (account.favouriteObservedAt ?? 0) && version >= (account.favoriteVersion ?? 0n)) {
      account.favouriteObservedAt = startedAt;
      account.favoriteVersion = version;
      account.favourites = new Set(favorites.map(normalize));
    }
    if (lists && startedAt >= (account.listObservedAt ?? 0) && version >= (account.listVersion ?? 0n)) {
      account.listObservedAt = startedAt;
      account.listVersion = version;
      account.lists = lists.map(list => ({
        key: JSON.stringify([bindingId, list.id]), name: list.name, bindingId, chats: new Set(list.chats.map(normalize))
      }));
    }
    this.remember(bindingId, account);
    return true;
  }

  forget(bindingId: string, kind: 'favourites' | 'lists', startedAt: number) {
    const account = this.accounts.get(bindingId) ?? {};
    const field = kind === 'favourites' ? 'favouriteObservedAt' : 'listObservedAt';
    if (startedAt < (account[field] ?? 0)) return;
    account[field] = startedAt;
    delete account[kind];
    this.remember(bindingId, account);
  }

  private remember(bindingId: string, account: AccountOrganization) {
    this.accounts.delete(bindingId);
    this.accounts.set(bindingId, account);
    if (this.accounts.size > 64) this.accounts.delete(this.accounts.keys().next().value!);
  }

  forInbox(bindingIds: string[], listKey?: string) {
    const accounts = new Map(bindingIds.map(id => [id, this.accounts.get(id)]));
    const blocks = new Map(this.blocks);
    const lists = [...accounts.values()].flatMap(account => account?.lists ?? []);
    const selectedList = lists.find(list => list.key === listKey);
    return {
      summary: {
        favouritesAvailable: [...accounts.values()].some(account => account?.favourites !== undefined),
        listsAvailable: [...accounts.values()].some(account => account?.lists !== undefined),
        lists: lists.map(({ chats: _chats, ...list }) => list).sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key))
      },
      match(read: InboxAccountRead) {
        const account = accounts.get(read.bindingId);
        const addresses = [read.chatId, ...read.aliases].map(normalize);
        const block = addresses.flatMap(address => {
          const value = blocks.get(JSON.stringify([read.bindingId, address]));
          return value ? [value] : [];
        }).sort((a, b) => b.startedAt - a.startedAt)[0];
        return {
          ...(block?.blocked !== undefined ? { blocked: block.blocked } : {}),
          ...(account?.favourites ? { favourite: addresses.some(address => account.favourites!.has(address)) } : {}),
          ...(selectedList && addresses.some(address => selectedList.chats.has(address)) ? { listKeys: [selectedList.key] } : {})
        };
      }
    };
  }
}
