import { describe, expect, it, vi } from 'vitest';
import { profileExtensionChats } from '../src/platform/operatorConsole/pluginExtensionContext';

describe('tool targets for a shared profile', () => {
  it('returns the unit for each serving chat and omits unassigned and shadowed chats', async () => {
    const groups = ['first','second','unassigned','shadowed'].map(chatId => ({ chatId, displayName: chatId,
      communityMetadata: { isCommunity: chatId === 'second' }, chatProfiles: [{ botProfileId: chatId === 'shadowed' ? 'different' : 'shared' }] }));
    const db = { groupRegistry: { findMany: vi.fn().mockResolvedValue(groups) }, unitChat: { findMany: vi.fn().mockResolvedValue([
      { chatId: 'first', unitId: 'unit-a' }, { chatId: 'second', unitId: 'unit-b' }
    ]) } };
    expect(await profileExtensionChats(db as never, 'mag', 'shared')).toEqual([
      { chatId: 'first', name: 'first', kind: 'group', domainId: 'unit-a' },
      { chatId: 'second', name: 'second', kind: 'community', domainId: 'unit-b' }
    ]);
    expect(db.groupRegistry.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      runtimeBindingId: 'mag', enrollmentStatus: 'ENROLLED', standsAside: false
    }) }));
  });
});
