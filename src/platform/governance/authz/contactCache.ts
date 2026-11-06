import { resolveWhatsAppAccountId } from '../../tenancy/accountTenant';
import type { PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';
import type { KnownContact, TransportAdapter } from '../../transport/transportTypes';

const DEACTIVATE_AFTER_MISSED_REFRESHES = 3;

export class ContactCacheService {
  constructor(private readonly db: PrismaClient = prisma, private readonly whatsAppAccountId: string = resolveWhatsAppAccountId()) {}

  async refresh(transport: Pick<TransportAdapter, 'getKnownContacts'>): Promise<number> {
    const contacts = await transport.getKnownContacts();
    const now = new Date();
    const model = this.model();
    if (!model) {
      return contacts.length;
    }

    const seenWids = new Set<string>();
    for (const contact of contacts) {
      if (!contact.wid || seenWids.has(contact.wid)) {
        continue;
      }
      seenWids.add(contact.wid);
      await this.upsertActiveContact(contact, now);
    }

    const activeRows = await model.findMany({
      where: { whatsAppAccountId: this.whatsAppAccountId, active: true },
      select: { wid: true, missedRefreshes: true }
    });
    for (const row of activeRows) {
      if (seenWids.has(row.wid)) {
        continue;
      }
      const missedRefreshes = row.missedRefreshes + 1;
      await model.update({
        where: { whatsAppAccountId_wid: { whatsAppAccountId: this.whatsAppAccountId, wid: row.wid } },
        data: {
          missedRefreshes,
          lastRefreshAt: now,
          ...(missedRefreshes >= DEACTIVATE_AFTER_MISSED_REFRESHES ? { active: false } : {})
        }
      });
    }

    return seenWids.size;
  }

  async isKnownContact(wid: string, transport?: Pick<TransportAdapter, 'isKnownContact'> | undefined): Promise<boolean> {
    const model = this.model();
    const cached = model
      ? await model.findUnique({
          where: { whatsAppAccountId_wid: { whatsAppAccountId: this.whatsAppAccountId, wid } },
          select: { active: true }
        })
      : null;
    if (cached?.active) {
      return true;
    }

    if (!transport) {
      return false;
    }

    const live = await transport.isKnownContact(wid);
    if (live && model) {
      await this.upsertActiveContact({ wid }, new Date());
    }
    return live;
  }

  async rememberContact(contact: Pick<KnownContact, 'wid' | 'displayName'>): Promise<void> {
    await this.upsertActiveContact(contact, new Date());
  }

  async activeContacts(transport?: Pick<TransportAdapter, 'getKnownContacts'> | undefined): Promise<KnownContact[]> {
    const model = this.model();
    if (!model) {
      return transport ? transport.getKnownContacts() : [];
    }
    const contacts = await model.findMany({
      where: { whatsAppAccountId: this.whatsAppAccountId, active: true },
      select: { wid: true, displayName: true },
      orderBy: { wid: 'asc' }
    });
    return contacts.map((contact) => ({
      wid: contact.wid,
      ...(contact.displayName ? { displayName: contact.displayName } : {})
    }));
  }

  private async upsertActiveContact(contact: Pick<KnownContact, 'wid' | 'displayName'>, now: Date): Promise<void> {
    const model = this.model();
    if (!model || !contact.wid) {
      return;
    }
    const displayName = cleanDisplayName(contact.displayName);
    await model.upsert({
      where: { whatsAppAccountId_wid: { whatsAppAccountId: this.whatsAppAccountId, wid: contact.wid } },
      create: {
        whatsAppAccountId: this.whatsAppAccountId,
        wid: contact.wid,
        displayName: displayName ?? null,
        active: true,
        missedRefreshes: 0,
        firstSeenAt: now,
        lastSeenAt: now,
        lastRefreshAt: now
      },
      update: {
        ...(displayName ? { displayName } : {}),
        active: true,
        missedRefreshes: 0,
        lastSeenAt: now,
        lastRefreshAt: now
      }
    });
  }

  private model() {
    return (this.db as PrismaClient & { whatsAppAccountContact?: PrismaClient['whatsAppAccountContact'] }).whatsAppAccountContact;
  }

}

function cleanDisplayName(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
