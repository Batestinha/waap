import { describe, expect, it, vi } from 'vitest';
import { ChatArchiveAccessService } from '../src/platform/chatArchive/chatArchiveAccessService';
import { archiveMemberReader } from '../src/platform/chatArchive/archiveMemberReader';

const provider = { pluginId: 'vendor.archive', hostContracts: [{ contract: 'host.chat-archive.access.v1', serviceId: 'archive' }] };
const group = (chatId: string, member: boolean, hidden: boolean | null = false) => ({
  chatId, participantSyncStatus: 'success', participantsSyncedAt: new Date(), communityMetadata: { isHidden: hidden, visibilityObservedAt: new Date() as Date | null },
  chatProfiles: [{ botProfileId: 'profile', directlyAttached: true }], accessRecords: member ? [{ id: 'm' }] : []
});

function fixture(groups: ReturnType<typeof group>[], manifests = [provider], enabled = true,
  history: Array<{ chatId: string; isHidden: boolean | null; validUntil: Date | null }> = []) {
  const db = {
    groupRegistry: { findMany: vi.fn().mockResolvedValueOnce([{ chatId: 'own' }]).mockResolvedValue(groups) },
    unit: { findMany: vi.fn(async () => [{ id: 'unit', chats: groups }]) },
    waChatArchiveUnitLink: { findMany: vi.fn(async () => history) },
    pluginInstance: { findMany: vi.fn(async () => [{ botProfileId: 'profile' }]) }
  };
  const query = vi.fn(async () => ({ chatIds: [...groups.map(row => row.chatId), ...history.map(link => link.chatId), 'outside'] }));
  const read = archiveMemberReader(db as never, 'binding', manifests, async () => enabled, query);
  return { db, read, query };
}

describe('archive membership', () => {
  it('sends dated evidence without identifiers and rejects stale membership in dismantled groups', async () => {
    const dated = { ...provider, hostContracts: [...provider.hostContracts, { contract: 'host.archive-membership.v2', serviceId: 'archive' }] };
    const own = group('own', true);
    Object.assign(own.accessRecords[0]!, { identityId: 'private' });
    const h = fixture([own, group('removed', true, true)], [dated]);
    Object.assign(h.db, {
      dismantledChat: { findMany: async () => [{ chatId: 'removed', dismantledAt: new Date(123) }] },
      communityMembershipInterval: { findMany: async () => [
        { chatId: 'own', identityId: 'private', startedAt: new Date(55), endedAt: null },
        { chatId: 'own', identityId: 'other', startedAt: new Date(1), endedAt: null }
      ] }
    });
    expect(await h.read(['private', 'other'], 'unit')).toEqual(new Set(['own']));
    expect(h.query).toHaveBeenCalledWith(provider.pluginId, 'archive', 'unit', [
      { chatId: 'own', member: true, hidden: false, former: false, dismantledAt: null, intervals: [{ subject: 0, start: 55, end: null }] },
      { chatId: 'removed', member: false, hidden: true, former: true, dismantledAt: 123 }
    ]);
  });

  it('bounds a provider answer to the authorized unit, active profile and visibility evidence', async () => {
    const disabled = group('disabled', false);
    disabled.chatProfiles[0]!.botProfileId = 'other';
    const ambiguous = group('ambiguous', false);
    ambiguous.chatProfiles.push({ botProfileId: 'duplicate', directlyAttached: true });
    const h = fixture([group('own', true), group('shared', false), group('hidden', false, true),
      group('private', true, true), group('unknown', false, null), ambiguous, disabled]);
    expect(await h.read(['member'], 'unit')).toEqual(new Set(['own', 'shared', 'private']));
    expect(h.db.unit.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 'unit' }) }));
    expect(h.db.groupRegistry.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ runtimeBindingId: 'binding', standsAside: false, enrollmentStatus: { in: ['ENROLLED', 'LEFT'] } })
    }));
  });

  it('denies stale or failed membership checks before consulting the plugin', async () => {
    const h = fixture([{ ...group('own', true), participantsSyncedAt: new Date(0) },
      { ...group('hidden', true, true), participantSyncStatus: 'error' }, group('visible', false)]);
    expect(await h.read(['member'])).toEqual(new Set());
    expect(h.query).not.toHaveBeenCalled();
  });

  it('requires a visibility observation before sharing with nonmembers', async () => {
    const unverified = group('unverified', false);
    unverified.communityMetadata.visibilityObservedAt = null;
    const own = group('own', true);
    own.communityMetadata.visibilityObservedAt = null;
    const h = fixture([own, unverified, group('visible', false)]);
    expect(await h.read(['member'])).toEqual(new Set(['own', 'visible']));
    expect(h.query).toHaveBeenCalledWith(
      provider.pluginId, 'archive', 'unit', expect.arrayContaining([
        { chatId: 'unverified', member: false, hidden: null },
        { chatId: 'own', member: true, hidden: null }
      ])
    );
  });

  it('offers retired subgroups as nonmember evidence, visible unless last seen hidden (12-14)', async () => {
    const retired = (chatId: string, hidden: boolean | null) => ({ ...group(chatId, true, hidden), enrollmentStatus: 'LEFT',
      participantSyncStatus: 'failed', communityMetadata: { isHidden: hidden, visibilityObservedAt: null } });
    const h = fixture([group('own', true), retired('ended', null), retired('ended-visible', false), retired('ended-hidden', true)] as never);
    expect(await h.read(['member'])).toEqual(new Set(['own', 'ended', 'ended-visible']));
    expect(h.query).toHaveBeenCalledWith(provider.pluginId, 'archive', 'unit', expect.arrayContaining([
      { chatId: 'ended', member: false, hidden: false },
      { chatId: 'ended-hidden', member: false, hidden: true }
    ]));
    // Retired subgroups alone never make someone a member of the unit.
    const alone = fixture([retired('ended', null)] as never);
    expect(await alone.read(['member'])).toEqual(new Set());
    expect(alone.query).not.toHaveBeenCalled();
  });

  it('offers former chats of the unit as nonmember evidence, from their latest history link (USER 12-14)', async () => {
    const h = fixture([group('own', true)] as never, [provider], true, [
      { chatId: 'moved-out', isHidden: null, validUntil: new Date('2026-11-01') },
      { chatId: 'moved-hidden', isHidden: true, validUntil: new Date('2026-11-02') },
      { chatId: 'moved-hidden', isHidden: false, validUntil: new Date('2026-10-01') }
    ]);
    expect(await h.read(['member'])).toEqual(new Set(['own', 'moved-out']));
    expect(h.query).toHaveBeenCalledWith(provider.pluginId, 'archive', 'unit', expect.arrayContaining([
      { chatId: 'moved-out', member: false, hidden: false },
      { chatId: 'moved-hidden', member: false, hidden: true }
    ]));
    expect(h.db.waChatArchiveUnitLink.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { unitId: 'unit', chatId: { notIn: ['own'] } } }));
    // Former chats alone never make someone a member of the unit.
    const alone = fixture([group('own', false)] as never, [provider], true, [{ chatId: 'moved-out', isHidden: null, validUntil: new Date() }]);
    expect(await alone.read(['member'])).toEqual(new Set());
  });

  it('honors provider exclusions, including for previously visible groups', async () => {
    const h = fixture([group('own', true), group('restricted', false)]);
    h.query.mockResolvedValueOnce({ chatIds: ['own'] });
    expect(await h.read(['member'])).toEqual(new Set(['own']));
    h.query.mockRejectedValueOnce(Error('unavailable'));
    expect(await h.read(['member'])).toEqual(new Set());
  });

  it('rejects missing, ambiguous or disabled providers even for a direct member', async () => {
    for (const h of [fixture([group('own', true)], []), fixture([group('own', true)], [provider, provider]),
      fixture([group('own', true)], [provider], false)]) {
      expect(await h.read(['member'])).toEqual(new Set());
      expect(h.query).not.toHaveBeenCalled();
    }
  });
});

describe('ChatArchiveAccessService', () => {
  function service(allowedGroupIds: string[], known = true) {
    const db = {
      unitChat: { findMany: async () => ['own', 'excluded', 'other'].map(chatId => ({ unitId: 'unit', chatId, unit: { id: 'unit', name: 'Community' } })) },
      groupRegistry: { findMany: async () => allowedGroupIds.map(id => ({ id, chatId: id })) }
    };
    const reader = vi.fn(async () => new Set(['own', 'other']));
    const identity = { resolveStableIdentity: async () => known ? { identityId: 'id' } : null };
    const restrictions = { confinementsFor: async () => [{ unitIds: ['unit'], allowedGroupIds }] };
    return { reader, access: new ChatArchiveAccessService(db as never, 'account', 'binding', identity as never, restrictions as never, reader) };
  }

  it('does not grant a privileged bypass or restore groups excluded by the provider', async () => {
    const { access } = service(['own','excluded']);
    expect(await access.readableChatsForActor('admin')).toEqual({ kind: 'some', chatIds: ['own'] });
    expect(await access.canReadChat('admin', 'excluded')).toBe(false);
  });

  it('blocks expelled members and unresolved identities', async () => {
    expect(await service([]).access.canReadChat('member', 'own')).toBe(false);
    const { access, reader } = service(['own'], false);
    expect(await access.canReadChat('unknown', 'own')).toBe(false);
    expect(reader).not.toHaveBeenCalled();
  });
});
