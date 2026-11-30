import { describe, expect, it, vi } from 'vitest';
import { SCOPE_TRANSFER_NOTICES_PREFIX, ScopeTransferNotices } from '../src/platform/governance/scopes/scopeTransferNotices';

const NOW = new Date('2026-12-01T12:00:00Z');

function fakeDb(transfers: Array<{ id: string; status?: string; toBindingId?: string; appliedAt?: Date }>) {
  const settings = new Map<string, unknown>();
  const db = {
    scopeAccountTransfer: {
      findMany: vi.fn(async ({ where }: { where: { toBindingId: string; status: string } }) => transfers
        .map((transfer) => ({ scopeId: 'scope-tm', fromBindingId: 'bot-giz', toBindingId: 'bot-mag', fromAccountId: 'acct-giz', toAccountId: 'acct-mag',
          status: 'applied', appliedAt: new Date('2026-12-01T11:50:00Z'), ...transfer }))
        .filter((transfer) => transfer.toBindingId === where.toBindingId && transfer.status === where.status))
    },
    whatsAppAccount: { findMany: vi.fn(async () => [{ id: 'acct-giz', identityId: 'identity-giz' }, { id: 'acct-mag', identityId: 'identity-mag' }]) },
    botSetting: {
      findUnique: vi.fn(async ({ where }: { where: { key: string } }) => (settings.has(where.key) ? { valueJson: settings.get(where.key) } : null)),
      upsert: vi.fn(async ({ where, create, update }: { where: { key: string }; create: { valueJson: unknown }; update: { valueJson: unknown } }) => {
        settings.set(where.key, settings.has(where.key) ? update.valueJson : create.valueJson);
      })
    }
  };
  return { db, settings };
}

describe('ScopeTransferNotices', () => {
  it('delivers each applied transfer to the receiving account once, with both bots', async () => {
    const { db, settings } = fakeDb([{ id: 't1' }, { id: 't2', status: 'rolled_back' }, { id: 't3', toBindingId: 'bot-other' }]);
    const dispatch = vi.fn(async () => undefined);
    const notices = new ScopeTransferNotices({ db: db as never, bindingId: 'bot-mag', dispatch, now: () => NOW });
    expect(await notices.deliverPending()).toBe(1);
    expect(dispatch).toHaveBeenCalledWith({ scopeId: 'scope-tm', transferId: 't1', fromRuntimeBindingId: 'bot-giz', toRuntimeBindingId: 'bot-mag',
      fromBotIdentityId: 'identity-giz', toBotIdentityId: 'identity-mag', transferredAt: new Date('2026-12-01T11:50:00Z') });
    expect(await notices.deliverPending()).toBe(0);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(settings.get(SCOPE_TRANSFER_NOTICES_PREFIX + 'bot-mag')).toMatchObject({ delivered: [{ transferId: 't1' }] });
  });

  it('retries a transfer whose dispatch failed on the next pass', async () => {
    const { db } = fakeDb([{ id: 't1' }]);
    const dispatch = vi.fn().mockRejectedValueOnce(new Error('Plugins are not loaded yet')).mockResolvedValue(undefined);
    const notices = new ScopeTransferNotices({ db: db as never, bindingId: 'bot-mag', dispatch, now: () => NOW });
    expect(await notices.deliverPending()).toBe(0);
    expect(await notices.deliverPending()).toBe(1);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('runs one pass at a time', async () => {
    const { db } = fakeDb([{ id: 't1' }]);
    let release: () => void = () => undefined;
    const dispatch = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const notices = new ScopeTransferNotices({ db: db as never, bindingId: 'bot-mag', dispatch, now: () => NOW });
    const first = notices.deliverPending();
    const second = notices.deliverPending();
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
    release();
    expect(await first).toBe(1);
    expect(await second).toBe(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});
