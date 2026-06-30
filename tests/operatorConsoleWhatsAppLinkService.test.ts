import { EventEmitter } from 'node:events';
import { fork } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { WhatsAppLinkSessionStatus } from '@prisma/client';
import { OperatorConsoleWhatsAppLinkService } from '../src/platform/operatorConsole/whatsappLinkService';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    fork: vi.fn(() => new EventEmitter())
  };
});

describe('OperatorConsoleWhatsAppLinkService', () => {
  it('marks orphaned active link sessions stopped during startup recovery', async () => {
    const rows = new Map<string, { id: string; status: WhatsAppLinkSessionStatus; logs: string; stoppedAt: Date | null; lastError: string | null }>([
      ['active', { id: 'active', status: WhatsAppLinkSessionStatus.QR_WAITING, logs: '', stoppedAt: null, lastError: null }],
      ['ready', { id: 'ready', status: WhatsAppLinkSessionStatus.READY, logs: '', stoppedAt: null, lastError: null }]
    ]);
    const db = {
      whatsAppLinkSession: {
        findMany: vi.fn(async () => [...rows.values()].filter((row) => row.status === WhatsAppLinkSessionStatus.QR_WAITING).map((row) => ({ id: row.id }))),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          const row = rows.get(where.id);
          return row ? { logs: row.logs } : null;
        }),
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<{ status: WhatsAppLinkSessionStatus; logs: string; stoppedAt: Date; lastError: string | null }> }) => {
          const row = rows.get(where.id);
          if (!row) throw new Error(`Missing row ${where.id}`);
          Object.assign(row, data);
          return row;
        })
      }
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, {} as never, db as never);

    await expect(service.recoverOrphanedSessions()).resolves.toBe(1);

    expect(rows.get('active')).toMatchObject({
      status: WhatsAppLinkSessionStatus.STOPPED,
      lastError: 'Linker process was not active after operator console startup. Start linking again.'
    });
    expect(rows.get('active')?.stoppedAt).toBeInstanceOf(Date);
    expect(rows.get('active')?.logs).toContain('Marked stale link session stopped during operator console startup.');
    expect(rows.get('ready')?.status).toBe(WhatsAppLinkSessionStatus.READY);
  });

  it('requires explicit runtime stop confirmation before forgetting a running account', async () => {
    const db = linkDbFixture();
    const profiles = {
      runningRuntimesForAccount: vi.fn(async () => [{ envFile: '.env.account-a', botBindingId: 'binding-a', botProfileId: 'profile-a' }]),
      stopBot: vi.fn(async () => undefined),
      deleteAccountBindings: vi.fn(async () => ({ botAccountId: 'account-a', deletedBindings: 0, deletedEnvFiles: [] }))
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.forgetAccount('account-a', { confirm: true })).rejects.toThrow('Confirm runtime stop before forgetting');

    expect(profiles.stopBot).not.toHaveBeenCalled();
  });

  it('stops running account runtimes before starting linked account forget', async () => {
    vi.mocked(fork).mockClear();
    const db = linkDbFixture();
    const profiles = {
      runningRuntimesForAccount: vi.fn()
        .mockResolvedValueOnce([{ envFile: '.env.account-a', botBindingId: 'binding-a', botProfileId: 'profile-a' }])
        .mockResolvedValueOnce([]),
      stopBot: vi.fn(async () => undefined),
      deleteAccountBindings: vi.fn(async () => ({ botAccountId: 'account-a', deletedBindings: 0, deletedEnvFiles: [] }))
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.forgetAccount('account-a', { confirm: true, stopRunningRuntime: true })).resolves.toMatchObject({
      accountId: 'account-a',
      deletePending: true,
      account: { botAccountId: 'account-a', boundWid: '351111111111@c.us' },
      session: { status: WhatsAppLinkSessionStatus.UNLINKING, active: true }
    });

    expect(profiles.stopBot).toHaveBeenCalledWith('.env.account-a');
    expect(profiles.deleteAccountBindings).not.toHaveBeenCalled();
    expect(vi.mocked(fork)).toHaveBeenCalled();
  });

  it('deletes an already unlinked account immediately', async () => {
    vi.mocked(fork).mockClear();
    const db = linkDbFixture({ boundWid: null });
    const profiles = {
      runningRuntimesForAccount: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined),
      deleteAccountBindings: vi.fn(async () => ({ botAccountId: 'account-a', deletedBindings: 2, deletedEnvFiles: ['.env.account-a'] }))
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.forgetAccount('account-a', { confirm: true })).resolves.toMatchObject({
      accountId: 'account-a',
      deleted: true,
      deletedBindings: 2,
      deletedEnvFiles: ['.env.account-a']
    });

    expect(profiles.deleteAccountBindings).toHaveBeenCalledWith('account-a');
    expect(db.botAccount.delete).toHaveBeenCalledWith({ where: { id: 'account-a' } });
    expect(vi.mocked(fork)).not.toHaveBeenCalled();
  });

  it('stops an active linker before forgetting an unbound account', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    child.exitCode = 0;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({ boundWid: null });
    const profiles = {
      runningRuntimeForAccount: vi.fn(async () => null),
      runningRuntimesForAccount: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined),
      deleteAccountBindings: vi.fn(async () => ({ botAccountId: 'account-a', deletedBindings: 1, deletedEnvFiles: ['.env.account-a'] }))
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await service.startAccountLinkSession('account-a');
    await expect(service.forgetAccount('account-a', { confirm: true })).resolves.toMatchObject({
      accountId: 'account-a',
      deleted: true,
      deletedBindings: 1,
      deletedEnvFiles: ['.env.account-a']
    });

    expect(child.send).toHaveBeenCalledWith({ type: 'stop' });
    expect(db.whatsAppLinkSession.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: WhatsAppLinkSessionStatus.STOPPED })
    }));
    expect(db.botAccount.delete).toHaveBeenCalledWith({ where: { id: 'account-a' } });
  });
});

function linkDbFixture(options: { boundWid?: string | null } = {}) {
  const accounts = new Map([
    ['account-a', {
      id: 'account-a',
      displayName: 'Account A',
      boundWid: options.boundWid === undefined ? '351111111111@c.us' : options.boundWid,
      createdAt: new Date('2026-06-30T00:00:00Z'),
      lastReadyAt: new Date('2026-06-30T00:01:00Z')
    }]
  ]);
  const sessions: Array<{
    id: string;
    botAccountId: string;
    status: WhatsAppLinkSessionStatus;
    qrCodeJson: null;
    pairingCodeJson: null;
    startedAt: Date;
    lastQrAt: null;
    readyAt: null;
    stoppedAt: null;
    expiresAt: null;
    lastError: null;
    logs: string;
  }> = [];
  return {
    botAccount: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => accounts.get(where.id) ?? null),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        const account = accounts.get(where.id);
        if (!account) throw new Error(`Missing account ${where.id}`);
        accounts.delete(where.id);
        return account;
      })
    },
    whatsAppLinkSession: {
      create: vi.fn(async ({ data }: { data: { botAccountId: string; status: WhatsAppLinkSessionStatus } }) => {
        const session = {
          id: `session-${sessions.length + 1}`,
          botAccountId: data.botAccountId,
          status: data.status,
          qrCodeJson: null,
          pairingCodeJson: null,
          startedAt: new Date('2026-06-30T00:02:00Z'),
          lastQrAt: null,
          readyAt: null,
          stoppedAt: null,
          expiresAt: null,
          lastError: null,
          logs: ''
        };
        sessions.push(session);
        return session;
      }),
      findFirst: vi.fn(async ({ where }: { where: { botAccountId: string } }) =>
        [...sessions].reverse().find((session) => session.botAccountId === where.botAccountId) ?? null),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        sessions.find((session) => session.id === where.id) ?? null),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<{ logs: string }> }) => {
        const session = sessions.find((candidate) => candidate.id === where.id);
        if (!session) throw new Error(`Missing session ${where.id}`);
        Object.assign(session, data);
        return session;
      })
    }
  };
}
