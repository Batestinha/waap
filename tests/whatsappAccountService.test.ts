import { describe, expect, it, vi } from 'vitest';
import {
  ensureWhatsAppAccountForPhone,
  ensureWhatsAppAccountForResolvedIdentity
} from '../src/platform/whatsapp/accountService';
import { IdentityAddressTestDouble } from './identityAddressTestDouble';

describe('WhatsApp account service', () => {
  const profileName = 'Test WhatsApp profile';

  it('does not store phone, WID, or generated session IDs as account display names', async () => {
    const phoneDb = fakeDb();
    const identities = new IdentityAddressTestDouble();

    await expect(ensureWhatsAppAccountForPhone(
      phoneDb as never,
      '+351 920 121 402',
      '+351920121402'
    )).resolves.toMatchObject({
      identityId: null,
      wid: null,
      phoneNumber: '351920121402',
      displayName: null
    });
    const resolvedDb = fakeDb();
    const identity = await identities.resolveStableIdentity('351920121402@c.us');
    await expect(ensureWhatsAppAccountForResolvedIdentity(resolvedDb as never, identity, '351920121402@c.us')).resolves.toMatchObject({
      wid: '351920121402@c.us',
      phoneNumber: '351920121402',
      displayName: null
    });
    await expect(ensureWhatsAppAccountForResolvedIdentity(resolvedDb as never, identity, 'wa-link-f87919')).resolves.toMatchObject({
      displayName: null
    });
    await expect(ensureWhatsAppAccountForResolvedIdentity(resolvedDb as never, identity, profileName)).resolves.toMatchObject({
      displayName: profileName
    });
  });

  it('does not derive a principal from an operator-entered phone number', async () => {
    const db = fakeDb();
    const identities = new IdentityAddressTestDouble([{
      wid: '118000720031768@lid',
      aliases: ['118000720031768@lid', '351920121402@c.us'],
      identityId: 'existing-provider-principal'
    }]);
    const resolveTypedPhone = vi.spyOn(identities, 'resolveStableIdentityReference');

    await expect(ensureWhatsAppAccountForPhone(
      db as never,
      '+351 920 121 402',
      profileName
    )).resolves.toMatchObject({
      identityId: null,
      wid: null,
      phoneNumber: '351920121402',
      displayName: profileName
    });

    expect(resolveTypedPhone).not.toHaveBeenCalled();
  });

  it('reuses the unbound phone account after the provider resolves its principal', async () => {
    const db = fakeDb();
    const identities = new IdentityAddressTestDouble([{
      wid: '118000720031768@lid',
      aliases: ['118000720031768@lid', '351920121402@c.us'],
      identityId: 'provider-proven-principal'
    }]);
    const pending = await ensureWhatsAppAccountForPhone(
      db as never,
      '+351 920 121 402',
      profileName
    );

    const resolved = await ensureWhatsAppAccountForResolvedIdentity(
      db as never,
      await identities.resolveStableIdentity('118000720031768@lid'),
      profileName
    );

    expect(resolved).toMatchObject({
      id: pending.id,
      identityId: 'provider-proven-principal',
      wid: '351920121402@c.us',
      phoneNumber: '351920121402'
    });
  });

  it('selects an account from the service principal instead of matching raw PN/LID aliases', async () => {
    const db = fakeDb();
    const identities = new IdentityAddressTestDouble([{
      wid: '118000720031768@lid',
      aliases: ['118000720031768@lid', '351920121402@c.us'],
      identityId: 'bot-identity'
    }]);

    const fromPhone = await ensureWhatsAppAccountForResolvedIdentity(
      db as never,
      await identities.resolveStableIdentity('351920121402@c.us'),
      profileName
    );
    const fromLid = await ensureWhatsAppAccountForResolvedIdentity(
      db as never,
      await identities.resolveStableIdentity('118000720031768@lid'),
      profileName
    );

    expect(fromLid?.id).toBe(fromPhone?.id);
    expect(fromLid).toMatchObject({
      wid: '351920121402@c.us',
      phoneNumber: '351920121402'
    });
  });
});

interface FakeWhatsAppAccount {
  id: string;
  identityId: string | null;
  wid: string | null;
  phoneNumber: string | null;
  displayName: string | null;
  phoneNumberVerifiedAt: Date | null;
  lastReadyAt: Date | null;
}

interface FakeWhatsAppAccountWhere {
  id?: string | undefined;
  identityId?: string | null | undefined;
  wid?: string | null | undefined;
  phoneNumber?: string | null | undefined;
}

function fakeDb() {
  const accounts: FakeWhatsAppAccount[] = [];
  const whatsAppAccount = {
    upsert: async (input: {
      where: { identityId?: string | undefined; phoneNumber?: string | undefined; wid?: string | undefined };
      create: { identityId?: string | null; wid?: string | null; phoneNumber?: string | null; displayName?: string | null };
      update: { identityId?: string | null; wid?: string | null; phoneNumber?: string | null; displayName?: string | null; phoneNumberVerifiedAt?: Date; lastReadyAt?: Date };
    }) => {
      const existing = findAccount(accounts, input.where);
      if (existing) {
        assertUniqueAccountUpdate(accounts, existing, input.update);
        applyAccountUpdate(existing, input.update);
        return existing;
      }
      const created = {
        id: `wa-${accounts.length + 1}`,
        identityId: input.create.identityId ?? null,
        wid: input.create.wid ?? input.where.wid ?? null,
        phoneNumber: input.create.phoneNumber ?? input.where.phoneNumber ?? null,
        displayName: input.create.displayName ?? null,
        phoneNumberVerifiedAt: null,
        lastReadyAt: null
      };
      assertUniqueAccount(accounts, created);
      accounts.push(created);
      return created;
    },
    findUnique: async (input: {
      where: { id?: string; identityId?: string | null; phoneNumber?: string | null; wid?: string | null };
    }) => findAccount(accounts, input.where) ?? null,
    findFirst: async (input: {
      where: { OR: Array<{ id?: string; identityId?: string | null; wid?: string | null; phoneNumber?: string | null }> };
    }) => accounts.find((account) => input.where.OR.some((candidate) => findAccount([account], candidate))) ?? null,
    update: async (input: {
      where: { id: string };
      data: { identityId?: string | null; wid?: string | null; phoneNumber?: string | null; displayName?: string | null; phoneNumberVerifiedAt?: Date; lastReadyAt?: Date };
    }) => {
      const existing = accounts.find((account) => account.id === input.where.id);
      if (!existing) {
        throw new Error(`Missing account ${input.where.id}`);
      }
      assertUniqueAccountUpdate(accounts, existing, input.data);
      applyAccountUpdate(existing, input.data);
      return existing;
    },
    create: async (input: {
      data: { identityId?: string | null; wid?: string | null; phoneNumber?: string | null; displayName?: string | null; phoneNumberVerifiedAt?: Date; lastReadyAt?: Date };
    }) => {
      const created = {
        id: `wa-${accounts.length + 1}`,
        identityId: input.data.identityId ?? null,
        wid: input.data.wid ?? null,
        phoneNumber: input.data.phoneNumber ?? null,
        displayName: input.data.displayName ?? null,
        phoneNumberVerifiedAt: input.data.phoneNumberVerifiedAt ?? null,
        lastReadyAt: input.data.lastReadyAt ?? null
      };
      assertUniqueAccount(accounts, created);
      accounts.push(created);
      return created;
    }
  };
  return {
    whatsAppAccount,
    $transaction: async <Result>(callback: (transaction: { whatsAppAccount: typeof whatsAppAccount }) => Promise<Result>) =>
      callback({ whatsAppAccount })
  };
}

function applyAccountUpdate(
  account: FakeWhatsAppAccount,
  data: { identityId?: string | null; wid?: string | null; phoneNumber?: string | null; displayName?: string | null; phoneNumberVerifiedAt?: Date; lastReadyAt?: Date }
): void {
  if (Object.hasOwn(data, 'identityId')) {
    account.identityId = data.identityId ?? null;
  }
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

function findAccount(
  accounts: FakeWhatsAppAccount[],
  where: FakeWhatsAppAccountWhere
): FakeWhatsAppAccount | undefined {
  return accounts.find((account) =>
    (where.id !== undefined && account.id === where.id) ||
    (where.identityId !== undefined && account.identityId === where.identityId) ||
    (where.wid !== undefined && account.wid === where.wid) ||
    (where.phoneNumber !== undefined && account.phoneNumber === where.phoneNumber)
  );
}

function assertUniqueAccountUpdate(
  accounts: FakeWhatsAppAccount[],
  existing: FakeWhatsAppAccount,
  data: { identityId?: string | null; wid?: string | null; phoneNumber?: string | null }
): void {
  assertUniqueAccount(accounts, {
    ...existing,
    ...(Object.hasOwn(data, 'identityId') ? { identityId: data.identityId ?? null } : {}),
    ...(Object.hasOwn(data, 'wid') ? { wid: data.wid ?? null } : {}),
    ...(Object.hasOwn(data, 'phoneNumber') ? { phoneNumber: data.phoneNumber ?? null } : {})
  }, existing.id);
}

function assertUniqueAccount(
  accounts: FakeWhatsAppAccount[],
  candidate: Pick<FakeWhatsAppAccount, 'id' | 'identityId' | 'wid' | 'phoneNumber'>,
  ignoredId?: string
): void {
  const duplicate = accounts.find((account) => account.id !== ignoredId && (
    (candidate.identityId !== null && account.identityId === candidate.identityId) ||
    (candidate.wid !== null && account.wid === candidate.wid) ||
    (candidate.phoneNumber !== null && account.phoneNumber === candidate.phoneNumber)
  ));
  if (duplicate) {
    throw new Error(`Unique account constraint failed against ${duplicate.id}.`);
  }
}
