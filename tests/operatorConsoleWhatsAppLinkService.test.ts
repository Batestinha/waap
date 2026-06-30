import { describe, expect, it, vi } from 'vitest';
import { WhatsAppLinkSessionStatus } from '@prisma/client';
import { OperatorConsoleWhatsAppLinkService } from '../src/platform/operatorConsole/whatsappLinkService';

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
});
