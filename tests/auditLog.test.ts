import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { createAuditRow, PrismaAuditLogger } from '../src/platform/audit/auditLog';

const scopeForeignKey = () => new Prisma.PrismaClientKnownRequestError('Foreign key constraint violated on the constraint: `AuditLog_scopeId_fkey`',
  { code: 'P2003', clientVersion: 'test', meta: { field_name: 'AuditLog_scopeId_fkey (index)' } });

describe('audit log (B.2)', () => {
  it('keeps a unit that is no Bot Profile in the metadata instead of failing', async () => {
    const create = vi.fn().mockRejectedValueOnce(scopeForeignKey()).mockResolvedValueOnce({});
    await new PrismaAuditLogger({ auditLog: { create } } as never).record({
      scopeId: 'unit-abc', groupId: 'group-1', action: 'plugin.job', metadataJson: { pluginId: 'official.sticker-thief' }
    });
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]![0]).toEqual({ data: { action: 'plugin.job', groupId: 'group-1',
      metadataJson: { pluginId: 'official.sticker-thief', unitId: 'unit-abc' } } });
  });

  it('wraps metadata that is not an object, and adds it when there was none', async () => {
    const create = vi.fn().mockRejectedValueOnce(scopeForeignKey()).mockResolvedValueOnce({})
      .mockRejectedValueOnce(scopeForeignKey()).mockResolvedValueOnce({});
    const logger = new PrismaAuditLogger({ auditLog: { create } } as never);
    await logger.record({ scopeId: 'unit-abc', action: 'a', metadataJson: ['x'] });
    await logger.record({ scopeId: 'unit-abc', action: 'b' });
    expect(create.mock.calls[1]![0].data.metadataJson).toEqual({ value: ['x'], unitId: 'unit-abc' });
    expect(create.mock.calls[3]![0].data.metadataJson).toEqual({ unitId: 'unit-abc' });
  });

  it('still fails on any other error, and on a foreign key error without a scope', async () => {
    const other = new Error('database down');
    await expect(new PrismaAuditLogger({ auditLog: { create: vi.fn().mockRejectedValue(other) } } as never)
      .record({ scopeId: 'scope-1', action: 'a' })).rejects.toBe(other);
    await expect(new PrismaAuditLogger({ auditLog: { create: vi.fn().mockRejectedValue(scopeForeignKey()) } } as never)
      .record({ action: 'a' })).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
  });
});

describe('createAuditRow (B.2)', () => {
  it('returns the row it wrote, with the unit in the metadata when the scope is no Bot Profile', async () => {
    const create = vi.fn().mockRejectedValueOnce(scopeForeignKey()).mockResolvedValueOnce({ id: 'row-2' });
    expect(await createAuditRow({ auditLog: { create } } as never, {
      scopeId: 'unit-new-community', action: 'community_subgroup.complete.started', metadataJson: { stage: 'create' }
    })).toEqual({ id: 'row-2' });
    expect(create.mock.calls[1]![0]).toEqual({ data: { action: 'community_subgroup.complete.started',
      metadataJson: { stage: 'create', unitId: 'unit-new-community' } } });
  });
});
