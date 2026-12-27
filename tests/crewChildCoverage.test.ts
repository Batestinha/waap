import { describe, expect, it, vi } from 'vitest';
import { GroupManager } from '../src/platform/governance/groups/groupManager';
import { decideCrewChild } from '../src/platform/governance/groups/crewChildCoverage';
import { ownGroupUnitId } from '../src/platform/governance/units/unitMembership';
import { IdentityAccessService } from '../src/platform/governance/authz/accessPlanes';

const request = { groupId: 'child', rootChatId: 'root@g.us' };
function setup() {
  const child = { id: 'child', chatId: 'new@g.us', runtimeBindingId: 'creator', displayName: 'New', enrollmentStatus: 'ENROLLED',
    managementMode: 'OBSERVE', communityMetadata: { linkedParentChatId: request.rootChatId, metadataSource: 'whatsmeow.GetGroupInfo' }, capabilitySnapshots: [] };
  const root = { id: 'parent', runtimeBindingId: 'manager', chatId: request.rootChatId, managementMode: 'MANAGE' };
  const current = { origin: 'DIRECT', unitId: ownGroupUnitId(child.chatId), unit: { kind: 'GROUP', authority: null as object | null } };
  const parent = { origin: 'ROOT', unit: { id: 'community', name: 'Community', kind: 'COMMUNITY', rootChatId: root.chatId } };
  const db = {
    groupRegistry: { findFirst: vi.fn(async () => child), findMany: vi.fn(async () => [root]), findUnique: vi.fn(async () => child), updateMany: vi.fn(async () => ({ count: 1 })) },
    unitChat: { findUnique: vi.fn(async ({ where }) => where.chatId === child.chatId ? current as typeof current | null : parent) },
    unitAuthority: { findUnique: vi.fn(async () => ({ crewId: 'crew', state: 'ACTIVE', defaultProfileId: 'shared-profile', specialists: [], revision: 1 })) },
    bot: { findMany: vi.fn(async () => ['creator', 'manager'].map(id => ({ id, account: { runtimeBinding: { id } } }))) },
    groupCapabilitySnapshot: { findFirst: vi.fn(async () => null), create: vi.fn() }
  };
  const decide = vi.fn(async () => ({ kind: 'decided', pluginId: 'governor', decision: { enroll: true, unitIds: ['community'] } }));
  const govern = (bot: string) => decideCrewChild(db as never, request, bot, { decide } as never);
  return { db, decide, govern, current, child, root };
}

describe('community subgroup created by a different serving bot', () => {
  it('lets only the managing bot ask Governor about the actual unit, using the creator’s group', async () => {
    const f = setup();
    expect(await f.govern('creator')).toBeUndefined();
    expect(f.decide).not.toHaveBeenCalled();
    expect(await f.govern('manager')).toMatchObject({ pluginId: 'governor' });
    expect(f.decide).toHaveBeenCalledWith(expect.objectContaining({
      root: expect.objectContaining({ attachedUnits: [expect.objectContaining({ id: 'community', memberCollection: true })] }),
      child: expect.objectContaining({ id: 'child', managementMode: 'OBSERVE' })
    }));
    expect(f.db.groupRegistry.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      standsAside: false, whatsAppDeparture: null, communityMetadata: { linkedParentChatId: request.rootChatId, metadataSource: 'whatsmeow.GetGroupInfo' }
    }) }));
  });
  it('hands a newly enrolled, unassigned chat to the manager before the first join request', async () => {
    const f = setup();
    f.db.unitChat.findUnique.mockResolvedValueOnce(null);
    const handoff = vi.fn(async () => {
      f.db.unitChat.findUnique.mockResolvedValueOnce(null);
      expect(await f.govern('manager')).toMatchObject({ pluginId: 'governor' });
      f.current.unitId = 'community';
    });
    const groups = new GroupManager(f.db as never, {} as never, 'ac', 'creator', { requestChildCoverage: handoff });
    await groups.prepareMembershipRequest(f.child.chatId, {
      getGroupCapabilities: async () => ({ botIsMember: true, botIsAdmin: true, canApproveMembers: true })
    } as never);
    expect(handoff).toHaveBeenCalledWith('manager', request);
    expect(f.decide).toHaveBeenCalledOnce();
  });
  it('never assigns an unowned child to a paused community', async () => {
    const f = setup();
    f.db.unitChat.findUnique.mockResolvedValueOnce(null);
    const owner = await f.db.unitAuthority.findUnique();
    f.db.unitAuthority.findUnique.mockResolvedValueOnce({ ...owner, state: 'PAUSED' });
    expect(await f.govern('manager')).toBeUndefined();
    expect(f.decide).not.toHaveBeenCalled();
  });
  it('rejects an unrelated creator, independent assignment, ambiguous manager or refused policy', async () => {
    const f = setup();
    f.child.runtimeBindingId = 'stranger';
    expect(await f.govern('manager')).toBeUndefined();
    f.child.runtimeBindingId = 'creator';
    f.current.unit.authority = {};
    expect(await f.govern('manager')).toBeUndefined();
    f.current.unit.authority = null;
    f.db.groupRegistry.findMany.mockResolvedValueOnce([f.root, f.root]);
    expect(await f.govern('manager')).toBeUndefined();
    expect(f.decide).not.toHaveBeenCalled();
    f.decide.mockResolvedValueOnce({ kind: 'decided', pluginId: 'governor', decision: { enroll: false, unitIds: [] } });
    expect(await f.govern('manager')).toBeUndefined();
  });
  it('waits for the handoff and captures missing permissions before the first request', async () => {
    const f = setup();
    const handoff = vi.fn(async () => { f.current.unitId = 'community'; });
    const groups = new GroupManager(f.db as never, {} as never, 'ac', 'creator', { requestChildCoverage: handoff });
    const getGroupCapabilities = vi.fn(async () => ({ botIsMember: true, botIsAdmin: true, canSend: true, canApproveMembers: true }));
    await groups.prepareMembershipRequest(f.child.chatId, { getGroupCapabilities } as never);
    expect(handoff).toHaveBeenCalledWith('manager', request);
    expect(f.db.groupCapabilitySnapshot.create).toHaveBeenCalledWith({ data: expect.objectContaining({ groupId: 'child', canApproveMembers: true }) });
    await groups.prepareMembershipRequest(f.child.chatId, { getGroupCapabilities } as never);
    expect(handoff).toHaveBeenCalledOnce();
  });
  it('saves permission evidence from the initial roster without another WhatsApp lookup', async () => {
    const f = setup();
    const groups = new GroupManager(f.db as never, {} as never, 'ac', 'creator');
    const sync = vi.spyOn(IdentityAccessService.prototype, 'syncManagedGroupParticipants').mockResolvedValue(1);
    try {
      await groups.syncCurrentGroupMembers(f.child.chatId, { getGroupParticipantSnapshot: async () => ({
        participants: [], capabilities: { botIsMember: true, botIsAdmin: true, canApproveMembers: true }
      }) } as never);
      expect(f.db.groupCapabilitySnapshot.create).toHaveBeenCalledWith({ data: expect.objectContaining({ canApproveMembers: true }) });
    } finally { sync.mockRestore(); }
  });
});
