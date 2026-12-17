import { usableUnitWhere } from '../../../src/platform/governance/units/sharedProfiles';
import { describe, expect, it, vi } from 'vitest';
import { createPluginContactCapabilities, receiveCrewContact } from '../../../src/platform/pluginRuntime/runtime/pluginContactCapabilities';
import type { PluginManifest } from '../../../src/platform/pluginRuntime/manifest';
import { IdentityAddressTestDouble } from '../../identityAddressTestDouble';

function fixture() {
  const wid = '351900000001@c.us', lid = '100000000001@lid';
  const identities = new IdentityAddressTestDouble([{ wid, aliases: [wid, lid, '351900000001@s.whatsapp.net'], identityId: 'person' }]);
  const state = { name: undefined as string | undefined, firstName: undefined as string | undefined, enabled: true, covered: true, member: true,
    managementMode: 'MANAGE' as 'MANAGE' | 'OBSERVE', fail: false, confirm: true, botWid: undefined as string | undefined };
  const scope = { findFirst: vi.fn(async ({ where }: { where: { id: string; whatsAppAccountId: string } }) =>
    where.id === 'scope' ? { id: 'scope' } : null) };
  const auditLog = { findMany: vi.fn().mockResolvedValue([]) };
  const transport = {
    getCurrentBotWid: async () => state.botWid ?? 'bot@c.us',
    getKnownContacts: vi.fn(async () => state.name ? [{ wid: lid, displayName: state.name, firstName: state.firstName }] : []),
    getGroupParticipants: async () => state.member ? [{ wid: lid, isAdmin: false, isSuperAdmin: false }] : []
  };
  const execute = vi.fn(async ({ action }: { action: { contactName: string } }) => {
    if (state.fail) throw new Error('app-state conflict');
    if (state.confirm) state.name = action.contactName;
  });
  const input = { db: { unit: scope, auditLog } as never, accountId: 'account',
    manifest: { pluginId: 'official.address-book-sync', dangerousActions: ['contact.saveToAddressBook'] } as PluginManifest,
    scopes: { resolveGroupScopes: async () => state.covered ? [{ scopeId: 'child', groupId: 'group', groupWid: 'group@g.us', managementMode: state.managementMode }] : [],
      resolveEffectiveScopeIds: async () => ['scope', 'child'] },
    enabledFor: async () => state.enabled, resolve: (value: string) => identities.resolveStableIdentity(value),
    contactLookupAddresses: (identity: Parameters<typeof identities.contactLookupAddresses>[0]) => identities.contactLookupAddresses(identity), transport, actions: { execute } as never };
  const contacts = createPluginContactCapabilities(input);
  const request = { scopeId: 'scope', groupWid: 'group@g.us', wid, contactName: 'Fixture Person (Escalada)', expectedName: null, reason: 'fixture' };
  return { state, contacts, input, request, execute, scope, unit: scope, auditLog, lid };
}

describe('plugin contact capability', () => {
  it('keeps structured names with their matching contact alias and protects later first-name edits', async () => {
    const f = fixture();
    f.state.name = 'Fixture Person (Escalada) Person (Escalada)'; f.state.firstName = 'Fixture Person (Escalada)';
    expect(await f.contacts.inspect('scope', [f.request.wid])).toEqual([
      { identityId: 'person', wid: f.request.wid, contactName: f.state.name, firstName: f.state.firstName }
    ]);
    const repair = { ...f.request, expectedName: f.state.name, expectedFirstName: f.state.firstName };
    f.state.firstName = 'Manually edited first name';
    expect(await f.contacts.save(repair)).toMatchObject({ status: 'precondition-failed' });
    expect(f.execute).not.toHaveBeenCalled();
    f.state.firstName = repair.expectedFirstName;
    expect(await f.contacts.save(repair)).toMatchObject({ status: 'saved' });
  });
  it('serializes writes across contexts for one account and confirms PN/LID aliases', async () => {
    const f = fixture();
    const results = await Promise.all([f.contacts.save(f.request), createPluginContactCapabilities(f.input).save({ ...f.request, wid: f.lid })]);
    expect(results.map(result => result.status)).toEqual(['saved', 'unchanged']);
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(f.execute).toHaveBeenCalledWith(expect.objectContaining({ scopeId: 'scope', groupId: 'group',
      action: expect.objectContaining({ abortBatchOnFailure: true, contactName: 'Fixture Person (Escalada)' }) }));
  });

  it('preserves edits made after planning and supports exact historical repair preconditions', async () => {
    const f = fixture(); f.state.name = 'Manual edit';
    expect(await f.contacts.save({ ...f.request, expectedName: '+351900000001 (Escalada)' })).toMatchObject({ status: 'precondition-failed' });
    expect(f.execute).not.toHaveBeenCalled();
    f.state.name = '+351900000001 (Escalada)';
    expect(await f.contacts.save({ ...f.request, expectedName: f.state.name })).toMatchObject({ status: 'saved' });
  });

  it('propagates failures and requires confirmed readback without poisoning the queue', async () => {
    const f = fixture(); f.state.fail = true;
    await expect(f.contacts.save(f.request)).rejects.toThrow('conflict');
    f.state.fail = false; f.state.confirm = false;
    await expect(f.contacts.save(f.request)).rejects.toThrow('not confirmed');
    f.state.confirm = true;
    expect(await f.contacts.save(f.request)).toMatchObject({ status: 'saved' });
  });

  // Since 12-04 group coverage alone gates plugin writes (the scope resolver only returns enrolled groups); the old
  // MANAGE/OBSERVE management mode is no longer checked here.
  it('enforces account, plugin declaration, enabled scope, group coverage, membership and self exclusions', async () => {
    const f = fixture();
    await expect(f.contacts.save({ ...f.request, scopeId: 'foreign' })).rejects.toThrow('unavailable');
    f.state.enabled = false; await expect(f.contacts.save(f.request)).rejects.toThrow('disabled'); f.state.enabled = true;
    f.state.covered = false; await expect(f.contacts.save(f.request)).rejects.toThrow('Contact writes require a covered group.'); f.state.covered = true;
    f.state.member = false; await expect(f.contacts.save(f.request)).rejects.toThrow('no longer a member'); f.state.member = true;
    f.state.botWid = f.lid; await expect(f.contacts.save(f.request)).rejects.toThrow('itself');
    f.input.manifest.dangerousActions = []; await expect(f.contacts.inspect('scope', [f.request.wid])).rejects.toThrow('not declared');
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('reads only this plugin’s successful contact receipts in the authorized account scope', async () => {
    const f = fixture(); await f.contacts.readSaveReceipts('scope');
    expect(f.unit.findFirst).toHaveBeenCalledWith({ where: { id: 'scope', ...usableUnitWhere('account') }, select: { id: true } });
    expect(f.auditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
      scopeId: 'scope', action: 'plugin.action.executed', AND: [
        { targetJson: { path: ['pluginId'], equals: 'official.address-book-sync' } },
        { targetJson: { path: ['actionType'], equals: 'contact.saveToAddressBook' } }
      ] } }));
  });
});

describe('native crew contact delivery', () => {
  function delivery(audience: 'crew' | 'participants') {
    const f = fixture();
    const requiredConfig = { enabled: true, audience };
    const sourceEnabled = vi.fn(async () => true);
    const item = { id: 'item', crewId: 'unit/original-unit', sourceScopeId: 'original-unit', sourceBindingId: 'publisher', value: {
      kind: 'saved-contact', wid: f.request.wid, name: 'Crew name', audience, requiredConfig } };
    const db = { botSetting: { findUnique: async () => ({ valueJson: {
      crews: [{ id: 'crew', employerBindingId: 'publisher', workers: [{ bindingId: 'receiver' }] }] } }) },
      unitAuthority: { findUnique: async () => ({ crewId: 'crew' }) },
      pluginCrewItem: { findFirst: async () => item, count: async () => 1 },
      runtimeBinding: { findUniqueOrThrow: async () => ({ whatsAppAccountId: 'source-account' }) },
      whatsAppAccountContact: { findFirst: async () => ({ id: 'source-readback' }) },
      runtimeSetting: { findUnique: vi.fn().mockResolvedValue(null), upsert: vi.fn() } };
    const host = { ...f.input, crewDb: db as never, bindingId: 'receiver', sourceEnabled,
      manifest: { ...f.input.manifest, crewCollection: true } };
    return { ...f, host, sourceEnabled, db, requiredConfig };
  }
  it('uses the publishing profile and verifies the result on the actual receiver', async () => {
    const f = delivery('crew');
    await expect(receiveCrewContact(f.host, 'item', 2)).resolves.toBe('confirmed');
    expect(f.sourceEnabled).toHaveBeenCalledWith(f.host.manifest.pluginId, 'source-account', 'publisher', 'original-unit', f.requiredConfig);
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(f.db.runtimeSetting.upsert).toHaveBeenCalledTimes(1);
  });
  it('requires explicit whole-crew opt-in and current source consent', async () => {
    const local = delivery('participants');
    await expect(receiveCrewContact(local.host, 'item', 1)).resolves.toBe('preserved');
    expect(local.execute).not.toHaveBeenCalled();
    const f = delivery('crew');
    f.sourceEnabled.mockResolvedValue(false);
    await expect(receiveCrewContact(f.host, 'item', 1)).resolves.toBe('retry');
    expect(f.execute).not.toHaveBeenCalled();
  });
  it('protects a manually edited receiver name and checks provider readback before acknowledging a write', async () => {
    const f = delivery('crew');
    f.state.name = 'Edited on the phone';
    f.db.runtimeSetting.findUnique.mockResolvedValue({ valueJson: 'Older plugin name' });
    await expect(receiveCrewContact(f.host, 'item', 1)).resolves.toBe('preserved');
    expect(f.execute).not.toHaveBeenCalled();
    f.state.name = undefined; f.state.confirm = false;
    await expect(receiveCrewContact(f.host, 'item', 1)).resolves.toBe('retry');
    expect(f.db.runtimeSetting.upsert).not.toHaveBeenCalled();
  });
});
