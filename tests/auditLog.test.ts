import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { createAuditRow, PrismaAuditLogger } from '../src/platform/audit/auditLog';

const scopeForeignKey = () => new Prisma.PrismaClientKnownRequestError('Foreign key constraint violated on the constraint: `AuditLog_scopeId_fkey`',
  { code: 'P2003', clientVersion: 'test', meta: { field_name: 'AuditLog_scopeId_fkey (index)' } });

describe('audit log (12-14: AuditLog.scopeId references Unit)', () => {
  it('keeps a Bot Profile id that is no unit in the metadata instead of failing', async () => {
    const create = vi.fn().mockRejectedValueOnce(scopeForeignKey()).mockResolvedValueOnce({});
    await new PrismaAuditLogger({ auditLog: { create } } as never).record({
      scopeId: 'profile-abc', groupId: 'group-1', action: 'plugin.enabled', metadataJson: { pluginId: 'official.sticker-thief' }
    });
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]![0]).toEqual({ data: { action: 'plugin.enabled', groupId: 'group-1',
      metadataJson: { pluginId: 'official.sticker-thief', botProfileId: 'profile-abc' } } });
  });

  it('wraps metadata that is not an object, and adds it when there was none', async () => {
    const create = vi.fn().mockRejectedValueOnce(scopeForeignKey()).mockResolvedValueOnce({})
      .mockRejectedValueOnce(scopeForeignKey()).mockResolvedValueOnce({});
    const logger = new PrismaAuditLogger({ auditLog: { create } } as never);
    await logger.record({ scopeId: 'profile-abc', action: 'a', metadataJson: ['x'] });
    await logger.record({ scopeId: 'profile-abc', action: 'b' });
    expect(create.mock.calls[1]![0].data.metadataJson).toEqual({ value: ['x'], botProfileId: 'profile-abc' });
    expect(create.mock.calls[3]![0].data.metadataJson).toEqual({ botProfileId: 'profile-abc' });
  });

  it('still fails on any other error, and on a foreign key error without a scope', async () => {
    const other = new Error('database down');
    await expect(new PrismaAuditLogger({ auditLog: { create: vi.fn().mockRejectedValue(other) } } as never)
      .record({ scopeId: 'scope-1', action: 'a' })).rejects.toBe(other);
    await expect(new PrismaAuditLogger({ auditLog: { create: vi.fn().mockRejectedValue(scopeForeignKey()) } } as never)
      .record({ action: 'a' })).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
  });
});

describe('createAuditRow', () => {
  it('returns the row it wrote, with the Bot Profile in the metadata when the scope is no unit', async () => {
    const create = vi.fn().mockRejectedValueOnce(scopeForeignKey()).mockResolvedValueOnce({ id: 'row-2' });
    expect(await createAuditRow({ auditLog: { create } } as never, {
      scopeId: 'profile-own-id', action: 'plugin.config.updated', metadataJson: { stage: 'create' }
    })).toEqual({ id: 'row-2' });
    expect(create.mock.calls[1]![0]).toEqual({ data: { action: 'plugin.config.updated',
      metadataJson: { stage: 'create', botProfileId: 'profile-own-id' } } });
  });
});
