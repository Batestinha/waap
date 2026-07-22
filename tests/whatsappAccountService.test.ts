import { describe, expect, it } from 'vitest';
import {
  ensureWhatsAppAccountForPhone,
  ensureWhatsAppAccountForWid
} from '../src/platform/whatsapp/accountService';

describe('WhatsApp account service', () => {
  it('does not store phone, WID, or generated session IDs as account display names', async () => {
    const db = fakeDb();

    await expect(ensureWhatsAppAccountForPhone(db as never, '+351 920 121 402', '+351920121402')).resolves.toMatchObject({
      phoneNumber: '351920121402',
      displayName: null
    });
    await expect(ensureWhatsAppAccountForWid(db as never, '351920121402@c.us', '351920121402@c.us')).resolves.toMatchObject({
      wid: '351920121402@c.us',
      phoneNumber: '351920121402',
      displayName: null
    });
    await expect(ensureWhatsAppAccountForWid(db as never, '351920121402@c.us', 'wa-link-f87919')).resolves.toMatchObject({
      displayName: null
    });
    await expect(ensureWhatsAppAccountForWid(db as never, '351920121402@c.us', 'Magnelson')).resolves.toMatchObject({
      displayName: 'Magnelson'
    });
  });
});

function fakeDb() {
  const accounts: Array<{
    id: string;
    wid: string | null;
    phoneNumber: string | null;
    displayName: string | null;
    phoneNumberVerifiedAt: Date | null;
    lastReadyAt: Date | null;
  }> = [];
  return {
    whatsAppAccount: {
      upsert: async (input: {
        where: { phoneNumber?: string | undefined; wid?: string | undefined };
        create: { wid?: string | null; phoneNumber?: string | null; displayName?: string | null };
        update: { wid?: string | null; phoneNumber?: string | null; displayName?: string | null; phoneNumberVerifiedAt?: Date; lastReadyAt?: Date };
      }) => {
        const existing = accounts.find((account) =>
          (input.where.phoneNumber !== undefined && account.phoneNumber === input.where.phoneNumber) ||
          (input.where.wid !== undefined && account.wid === input.where.wid)
        );
        if (existing) {
          applyAccountUpdate(existing, input.update);
          return existing;
        }
        const created = {
          id: `wa-${accounts.length + 1}`,
          wid: input.create.wid ?? input.where.wid ?? null,
          phoneNumber: input.create.phoneNumber ?? input.where.phoneNumber ?? null,
          displayName: input.create.displayName ?? null,
          phoneNumberVerifiedAt: null,
          lastReadyAt: null
        };
        accounts.push(created);
        return created;
      },
      findFirst: async (input: { where: { OR: Array<{ wid?: string; phoneNumber?: string }> } }) =>
        accounts.find((account) => input.where.OR.some((candidate) =>
          (candidate.wid !== undefined && account.wid === candidate.wid) ||
          (candidate.phoneNumber !== undefined && account.phoneNumber === candidate.phoneNumber)
        )) ?? null,
      update: async (input: {
        where: { id: string };
        data: { wid?: string | null; phoneNumber?: string | null; displayName?: string | null; phoneNumberVerifiedAt?: Date; lastReadyAt?: Date };
      }) => {
        const existing = accounts.find((account) => account.id === input.where.id);
        if (!existing) {
          throw new Error(`Missing account ${input.where.id}`);
        }
        applyAccountUpdate(existing, input.data);
        return existing;
      },
      create: async (input: {
        data: { wid?: string | null; phoneNumber?: string | null; displayName?: string | null; phoneNumberVerifiedAt?: Date; lastReadyAt?: Date };
      }) => {
        const created = {
          id: `wa-${accounts.length + 1}`,
          wid: input.data.wid ?? null,
          phoneNumber: input.data.phoneNumber ?? null,
          displayName: input.data.displayName ?? null,
          phoneNumberVerifiedAt: input.data.phoneNumberVerifiedAt ?? null,
          lastReadyAt: input.data.lastReadyAt ?? null
        };
        accounts.push(created);
        return created;
      }
    }
  };
}

function applyAccountUpdate(
  account: {
    wid: string | null;
    phoneNumber: string | null;
    displayName: string | null;
    phoneNumberVerifiedAt: Date | null;
    lastReadyAt: Date | null;
  },
  data: { wid?: string | null; phoneNumber?: string | null; displayName?: string | null; phoneNumberVerifiedAt?: Date; lastReadyAt?: Date }
): void {
  if (Object.hasOwn(data, 'wid')) {
    account.wid = data.wid ?? null;
  }
  if (Object.hasOwn(data, 'phoneNumber')) {
    account.phoneNumber = data.phoneNumber ?? null;
  }
  if (Object.hasOwn(data, 'displayName')) {
    account.displayName = data.displayName ?? null;
  }
  if (Object.hasOwn(data, 'phoneNumberVerifiedAt')) {
    account.phoneNumberVerifiedAt = data.phoneNumberVerifiedAt ?? null;
  }
  if (Object.hasOwn(data, 'lastReadyAt')) {
    account.lastReadyAt = data.lastReadyAt ?? null;
  }
}
