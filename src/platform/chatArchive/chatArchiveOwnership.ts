import type { PrismaClient } from '@prisma/client';
import { crewRoleOf, readCrews } from '../governance/crews/crewRegistry';
import { normalizeDeviceWid } from '../identity/identityAddressService';
import type { ChatArchiveSearchResult } from './chatArchiveService';

type OwnershipDb = Pick<PrismaClient, 'botSetting' | 'runtimeBinding' | 'waMessage'>;

function accountAddress(value: string | null | undefined): string {
  return normalizeDeviceWid(value ?? '').toLowerCase().replace(/@s\.whatsapp\.net$/, '@c.us');
}

/** Classify the authorized page before projecting away account and author identifiers. */
export async function archiveOwnedMessages(
  db: OwnershipDb,
  archiveBindings: readonly string[],
  messages: readonly ChatArchiveSearchResult[],
): Promise<ReadonlySet<string>> {
  if (messages.length === 0) return new Set();
  const registry = await readCrews(db);
  const ownBindings = new Set(archiveBindings);
  for (const binding of archiveBindings) {
    const crew = crewRoleOf(registry, binding)?.crew;
    if (crew) {
      ownBindings.add(crew.employerBindingId);
      for (const worker of crew.workers) ownBindings.add(worker.bindingId);
    }
  }
  const bindings = [...ownBindings];
  const accounts = await db.runtimeBinding.findMany({
    where: { id: { in: bindings } },
    select: {
      whatsAppSession: { select: { wid: true } },
      account: { select: { wid: true, identityId: true, identity: { select: {
        wid: true, aliases: { select: { wid: true } },
      } } } },
    },
  });
  const principalIds = new Set(accounts.flatMap(({ account }) => account.identityId ? [account.identityId] : []));
  const addresses = new Set(accounts.flatMap(({ account, whatsAppSession }) => [
    account.wid, whatsAppSession.wid, account.identity?.wid, ...(account.identity?.aliases.map(alias => alias.wid) ?? []),
  ]).map(accountAddress).filter(Boolean));
  const owned = new Set<string>();
  const recordedAsOwn = new Map<string, string>();
  for (const message of messages) {
    const author = message.authorIdentity;
    if ((author && principalIds.has(author.identityId))
      || addresses.has(accountAddress(message.authorWid))
      || addresses.has(accountAddress(author?.canonicalWid))) {
      owned.add(message.searchDocumentId);
    } else if (message.fromMe) {
      recordedAsOwn.set(message.waMessageId, message.searchDocumentId);
    }
  }
  // Old rows may have no resolvable author. Their native own-message bit refers to
  // the bot that recorded the message, which can differ from the current reader.
  if (recordedAsOwn.size > 0) {
    const rows = await db.waMessage.findMany({
      where: { id: { in: [...recordedAsOwn.keys()] }, runtimeBindingId: { in: bindings }, fromMe: true },
      select: { id: true },
    });
    for (const row of rows) {
      const id = recordedAsOwn.get(row.id);
      if (id) owned.add(id);
    }
  }
  return owned;
}
