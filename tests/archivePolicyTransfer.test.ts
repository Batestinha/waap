import { describe, expect, it } from 'vitest';
import {
  CHAT_ARCHIVE_POLICY_KEY,
  moveScopeArchivePolicy,
  reconcileTransferredArchivePolicies,
  restoreScopeArchivePolicy
} from '../src/platform/chatArchive/archivePolicyTransfer';

type Where = { whatsAppAccountId_key: { whatsAppAccountId: string; key: string } };

function fakeDb(settings: Record<string, unknown>, extra: {
  transfers?: Array<{ id: string; scopeId: string; fromAccountId: string; toAccountId: string; status: string; appliedAt: Date }>;
  scopes?: Record<string, string>;
} = {}) {
  const rows = new Map(Object.entries(settings).map(([account, value]) => [account, value]));
  const audits: unknown[] = [];
  const pick = (where: Where) => (where.whatsAppAccountId_key.key === CHAT_ARCHIVE_POLICY_KEY ? where.whatsAppAccountId_key.whatsAppAccountId : '');
  const tx = {
    runtimeSetting: {
      findUnique: async ({ where }: { where: Where }) => (rows.has(pick(where)) ? { valueJson: rows.get(pick(where)) } : null),
      update: async ({ where, data }: { where: Where; data: { valueJson: unknown } }) => { rows.set(pick(where), data.valueJson); },
      create: async ({ data }: { data: { whatsAppAccountId: string; valueJson: unknown } }) => { rows.set(data.whatsAppAccountId, data.valueJson); },
      delete: async ({ where }: { where: Where }) => { rows.delete(pick(where)); }
    },
    scopeAccountTransfer: {
      findMany: async ({ where }: { where: { toAccountId: string; status: string } }) => (extra.transfers ?? [])
        .filter((row) => row.toAccountId === where.toAccountId && row.status === where.status)
        .sort((a, b) => b.appliedAt.getTime() - a.appliedAt.getTime())
    },
    botProfile: { findUnique: async ({ where }: { where: { id: string } }) => (extra.scopes?.[where.id] ? { whatsAppAccountId: extra.scopes[where.id] } : null) },
    auditLog: { create: async (input: unknown) => { audits.push(input); } }
  };
  const db = { ...tx, $transaction: async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx) };
  return { db: db as never, rows, audits };
}

const tmPolicy = { includeBotMessages: true, includeCommands: true, includePrivateChats: false, communityMemberAccess: false,
  noticeTemplate: 'Alternativamente podes ver o arquivo completo em {archiveUrl}' };

describe('scope archive settings follow a scope moved between bot accounts', () => {
  it('carries the entry to the target and leaves its own settings alone; rollback restores the target', async () => {
    const { db, rows } = fakeDb({
      mag: { archiveAllManagedGroups: true, scopeIds: ['tm', 'other'], scopePolicies: { tm: tmPolicy, other: { includeCommands: true } } },
      giz: { archiveAllManagedGroups: true, retentionDays: 90, scopeIds: [], scopePolicies: {} }
    });
    const receipt = await moveScopeArchivePolicy(db, { scopeId: 'tm', fromAccountId: 'mag', toAccountId: 'giz' });
    expect(receipt).toMatchObject({ moved: true, targetHadRow: true, previousInScopeIds: false, previousScopePolicy: null });
    expect(rows.get('giz')).toEqual({ archiveAllManagedGroups: true, retentionDays: 90, scopeIds: ['tm'], scopePolicies: { tm: tmPolicy } });
    await restoreScopeArchivePolicy(db, { scopeId: 'tm', toAccountId: 'giz', receipt });
    expect(rows.get('giz')).toEqual({ archiveAllManagedGroups: true, retentionDays: 90, scopeIds: [], scopePolicies: {} });
  });

  it('creates a row holding only the scope entry when the target had none, and removes it on rollback', async () => {
    const { db, rows } = fakeDb({ mag: { scopePolicies: { tm: tmPolicy } } });
    const receipt = await moveScopeArchivePolicy(db, { scopeId: 'tm', fromAccountId: 'mag', toAccountId: 'giz' });
    expect(rows.get('giz')).toEqual({ scopePolicies: { tm: tmPolicy } });
    await restoreScopeArchivePolicy(db, { scopeId: 'tm', toAccountId: 'giz', receipt });
    expect(rows.has('giz')).toBe(false);
  });

  it('does nothing when the source has no entry for the scope', async () => {
    const { db, rows } = fakeDb({ mag: { scopeIds: ['other'] }, giz: { scopeIds: [] } });
    expect((await moveScopeArchivePolicy(db, { scopeId: 'tm', fromAccountId: 'mag', toAccountId: 'giz' })).moved).toBe(false);
    expect(rows.get('giz')).toEqual({ scopeIds: [] });
  });

  it('reconciles earlier moves once, only for scopes still owned, never over an existing entry', async () => {
    const appliedAt = new Date('2026-11-30T15:29:00Z');
    const { db, rows, audits } = fakeDb({
      mag: { scopeIds: ['tm', 'b', 'gone'], scopePolicies: { tm: tmPolicy, b: { includeCommands: true }, gone: { includeCommands: true } } },
      giz: { scopeIds: [], scopePolicies: { b: { includeCommands: false } } }
    }, {
      transfers: [
        { id: 't1', scopeId: 'tm', fromAccountId: 'mag', toAccountId: 'giz', status: 'applied', appliedAt },
        { id: 't2', scopeId: 'b', fromAccountId: 'mag', toAccountId: 'giz', status: 'applied', appliedAt },
        { id: 't3', scopeId: 'gone', fromAccountId: 'mag', toAccountId: 'giz', status: 'applied', appliedAt }
      ],
      scopes: { tm: 'giz', b: 'giz', gone: 'mag' }
    });
    expect(await reconcileTransferredArchivePolicies(db, { accountId: 'giz', actor: 'test' })).toEqual(['tm']);
    expect(rows.get('giz')).toEqual({ scopeIds: ['tm'], scopePolicies: { b: { includeCommands: false }, tm: tmPolicy } });
    expect(audits).toHaveLength(1);
    expect(await reconcileTransferredArchivePolicies(db, { accountId: 'giz', actor: 'test' })).toEqual([]);
  });
});
