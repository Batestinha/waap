import { describe, expect, it, vi } from 'vitest';
import { IdentityAddressService } from '../src/platform/identity/identityAddressService';

describe('persisted identity archive chat addresses', () => {
  it('uses only the canonical identity and its persisted private aliases, without discovery or mutation', async () => {
    const findUnique = vi.fn(async () => ({ id: 'verified', wid: '351900000001@c.us', aliases: [{ wid: '123@lid' }, { wid: 'group@g.us' }] }));
    const source = { getContactAliases: vi.fn() };
    const service = new IdentityAddressService({ waIdentity: { findUnique } } as never);
    service.bindSource(source);
    expect(await service.privateArchiveChatIds('verified')).toEqual(['351900000001@c.us', '351900000001@s.whatsapp.net', '123@lid']);
    expect(findUnique).toHaveBeenCalledWith({ where: { id: 'verified' }, select: { wid: true, aliases: { select: { wid: true } } } });
    expect(source.getContactAliases).not.toHaveBeenCalled();
  });

  it('does not authorize any private archive if the verified identity no longer exists', async () => {
    const service = new IdentityAddressService({ waIdentity: { findUnique: vi.fn(async () => null) } } as never);
    expect(await service.privateArchiveChatIds('missing')).toEqual([]);
  });
});
