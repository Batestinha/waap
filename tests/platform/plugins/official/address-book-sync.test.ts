import { describe, expect, it, vi } from 'vitest';
import { identityAddressResolution } from '../../../identityAddressTestDouble';
import type { PluginAction } from '../../../../src/platform/pluginRuntime/runtime/pluginActionTypes';
import type { PluginParticipantChangeEvent } from '../../../../src/platform/pluginRuntime/types';
import { createAddressBookSyncHooks } from '../../../../src/plugins/official/address-book-sync/hooks';
import { addressBookSyncManifest } from '../../../../src/plugins/official/address-book-sync/manifest';
import { parseAddressBookSyncConfig } from '../../../../src/plugins/official/address-book-sync/config';
import { planAddressBookSync } from '../../../../src/plugins/official/address-book-sync/sync';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { pluginParticipantIdentity } from '../../../../src/platform/pluginRuntime/runtime/pluginParticipantIdentity';
import { runtimeContext } from './testUtils';

describe('official.address-book-sync', () => {
  it('defaults disabled with arrival triggers enabled', () => {
    expect(parseAddressBookSyncConfig({})).toMatchObject({
      enabled: false,
      saveOnJoin: true,
      saveOnAdd: true,
      saveOnApproval: true,
      suffix: '(Escalada)',
      exemptGroupChatIds: [],
      dedupeTtlSeconds: 86_400
    });
  });

  it('does nothing when disabled', async () => {
    const getGroupParticipants = vi.fn(async () => []);
    const hooks = createAddressBookSyncHooks(runtimeContext({
      pluginId: addressBookSyncManifest.pluginId,
      manifest: addressBookSyncManifest,
      config: { enabled: false },
      getGroupParticipants,
      isKnownContact: vi.fn(async () => false)
    }));

    await expect(hooks.onParticipantChange?.(participantEvent())).resolves.toBeUndefined();
    expect(getGroupParticipants).not.toHaveBeenCalled();
  });

  it('uses the boundary-resolved actor identity for scoped configuration', async () => {
    const configFor = vi.fn().mockResolvedValue({ enabled: false });
    const hooks = createAddressBookSyncHooks(runtimeContext({
      pluginId: addressBookSyncManifest.pluginId,
      manifest: addressBookSyncManifest,
      configFor
    }));

    await expect(hooks.onParticipantChange?.(participantEvent({
      actorIdentity: participantIdentity('admin@lid')
    }))).resolves.toBeUndefined();

    expect(configFor).toHaveBeenCalledWith('scope-1', 'identity:admin@lid');
  });

  it('saves unknown joining members with participant display names', async () => {
    const isKnownContact = vi.fn(async () => false);
    const hooks = createAddressBookSyncHooks(runtimeContext({
      pluginId: addressBookSyncManifest.pluginId,
      manifest: addressBookSyncManifest,
      config: { enabled: true },
      getGroupParticipants: vi.fn(async () => [
        { wid: 'member@lid', displayName: 'Ana Rocha', isAdmin: false, isSuperAdmin: false }
      ]),
      isKnownContact,
      resolveIdentityAddress: vi.fn(async () => identityAddressResolution(
        'member@lid',
        ['member@lid', '351900000001@c.us'],
        'member@lid'
      ))
    }));

    await expect(hookActions(hooks.onParticipantChange?.(participantEvent({
      affectedIdentities: [participantIdentity(
        'member@lid',
        ['member@lid', '351900000001@c.us'],
        'member@lid'
      )]
    })))).resolves.toEqual([
      {
        type: 'contact.saveToAddressBook',
        wid: '351900000001@c.us',
        displayName: 'Ana Rocha (Escalada)',
        sourceGroupWid: 'group@g.us',
        reason: 'official.address-book-sync'
      }
    ]);
    expect(isKnownContact).toHaveBeenCalledTimes(1);
    expect(isKnownContact).toHaveBeenCalledWith('351900000001@c.us');
  });

  it('uses the target wid when no participant display name is available', async () => {
    const hooks = createAddressBookSyncHooks(runtimeContext({
      pluginId: addressBookSyncManifest.pluginId,
      manifest: addressBookSyncManifest,
      config: { enabled: true },
      getGroupParticipants: vi.fn(async () => [
        { wid: 'new@c.us', isAdmin: false, isSuperAdmin: false }
      ]),
      isKnownContact: vi.fn(async () => false)
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent({
      affectedIdentities: [participantIdentity('new@c.us')]
    })));

    expect(actions).toMatchObject([
      {
        type: 'contact.saveToAddressBook',
        wid: 'new@c.us',
        displayName: 'new@c.us (Escalada)'
      }
    ]);
  });

  it('skips known contacts and duplicate participant events', async () => {
    const isKnownContact = vi.fn(async (wid: string) => wid === 'known@c.us');
    const hooks = createAddressBookSyncHooks(runtimeContext({
      pluginId: addressBookSyncManifest.pluginId,
      manifest: addressBookSyncManifest,
      config: { enabled: true },
      getGroupParticipants: vi.fn(async () => [
        { wid: 'known@c.us', displayName: 'Known', isAdmin: false, isSuperAdmin: false },
        { wid: 'new@c.us', displayName: 'New', isAdmin: false, isSuperAdmin: false }
      ]),
      isKnownContact
    }));

    const first = await hookActions(hooks.onParticipantChange?.(participantEvent({
      affectedIdentities: [participantIdentity('known@c.us'), participantIdentity('new@c.us')]
    })));
    const second = await hookActions(hooks.onParticipantChange?.(participantEvent({
      affectedIdentities: [participantIdentity('new@c.us')]
    })));

    expect(first).toEqual([
      expect.objectContaining({
        type: 'audit.record',
        action: 'address-book-sync.skipped',
        metadataJson: { reason: 'known-contact' }
      }),
      expect.objectContaining({
        type: 'contact.saveToAddressBook',
        wid: 'new@c.us',
        displayName: 'New (Escalada)'
      })
    ]);
    expect(second).toEqual([
      expect.objectContaining({
        type: 'audit.record',
        action: 'address-book-sync.skipped',
        metadataJson: { reason: 'duplicate-event' }
      })
    ]);
  });

  it('ignores membership requests before approval', async () => {
    const getGroupParticipants = vi.fn(async () => []);
    const hooks = createAddressBookSyncHooks(runtimeContext({
      pluginId: addressBookSyncManifest.pluginId,
      manifest: addressBookSyncManifest,
      config: { enabled: true },
      getGroupParticipants,
      isKnownContact: vi.fn(async () => false)
    }));

    await expect(hooks.onParticipantChange?.(participantEvent({ action: 'membership_request' }))).resolves.toBeUndefined();
    expect(getGroupParticipants).not.toHaveBeenCalled();
  });

  it('plans backfill saves for all current unknown participants without mutating dedupe during dry-run', async () => {
    const ephemeralStore = new MemoryPluginEphemeralStore(addressBookSyncManifest.pluginId);
    const input = {
      runtime: {
        ephemeralStore,
        resolveIdentityAddress: vi.fn(async (wid: string) => identityAddressResolution(wid)),
        isKnownContact: vi.fn(async () => false)
      },
      target: {
        scopeId: 'scope-1',
        chatId: 'group@g.us',
        participantAction: 'backfill'
      },
      config: parseAddressBookSyncConfig({ enabled: true }),
      participants: [
        { wid: 'ana@c.us', displayName: 'Ana Rocha', isAdmin: false, isSuperAdmin: false },
        { wid: 'bea@c.us', displayName: 'Bea Costa', isAdmin: false, isSuperAdmin: false }
      ],
      targetIdentities: [participantIdentity('ana@c.us'), participantIdentity('bea@c.us')]
    };

    const dryRun = await planAddressBookSync({ ...input, dryRun: true });
    const run = await planAddressBookSync(input);

    expect(dryRun.actions).toEqual([]);
    expect(dryRun.summary).toMatchObject({ scanned: 2, wouldSave: 2, saveRequests: 0, skipped: 0 });
    expect(run.actions).toEqual([
      expect.objectContaining({ type: 'contact.saveToAddressBook', wid: 'ana@c.us', displayName: 'Ana Rocha (Escalada)' }),
      expect.objectContaining({ type: 'contact.saveToAddressBook', wid: 'bea@c.us', displayName: 'Bea Costa (Escalada)' })
    ]);
    expect(run.summary).toMatchObject({ scanned: 2, wouldSave: 0, saveRequests: 2, skipped: 0 });
  });

  it('skips known contacts and bot aliases during backfill planning', async () => {
    const plan = await planAddressBookSync({
      runtime: {
        ephemeralStore: new MemoryPluginEphemeralStore(addressBookSyncManifest.pluginId),
        resolveIdentityAddress: vi.fn(async (wid: string) => identityAddressResolution(wid)),
        isKnownContact: vi.fn(async (wid: string) => wid === 'known@c.us')
      },
      target: {
        scopeId: 'scope-1',
        chatId: 'group@g.us',
        participantAction: 'backfill'
      },
      config: parseAddressBookSyncConfig({ enabled: true }),
      participants: [
        { wid: 'known@c.us', displayName: 'Known', isAdmin: false, isSuperAdmin: false },
        { wid: 'bot@c.us', displayName: 'Bot', isAdmin: true, isSuperAdmin: false },
        { wid: 'new@c.us', displayName: 'New', isAdmin: false, isSuperAdmin: false }
      ],
      targetIdentities: [
        participantIdentity('known@c.us'),
        participantIdentity('bot@c.us'),
        participantIdentity('new@c.us')
      ],
      botIdentityIds: [participantIdentity('bot@c.us').identityId]
    });

    expect(plan.actions).toEqual([
      expect.objectContaining({ type: 'contact.saveToAddressBook', wid: 'new@c.us', displayName: 'New (Escalada)' })
    ]);
    expect(plan.summary).toMatchObject({
      scanned: 3,
      saveRequests: 1,
      skipped: 2,
      skippedReasons: {
        'known-contact': 1,
        'self-recipient': 1
      }
    });
  });
});

async function hookActions(value: Promise<PluginAction[] | void> | PluginAction[] | void): Promise<PluginAction[]> {
  const resolved = await value;
  return Array.isArray(resolved) ? resolved : [];
}

function participantEvent(overrides: Partial<PluginParticipantChangeEvent> = {}): PluginParticipantChangeEvent {
  return {
    pluginId: addressBookSyncManifest.pluginId,
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'group@g.us',
    managementMode: 'MANAGE',
    receivedAt: new Date('2026-07-19T12:00:00.000Z'),
    eventId: 'event-1',
    chatId: 'group@g.us',
    affectedIdentities: [participantIdentity('new@c.us')],
    botIdentityIds: [],
    action: 'join',
    ...overrides
  };
}

function participantIdentity(wid: string, aliases: string[] = [wid], deliveryChatId = aliases[0] ?? wid) {
  return pluginParticipantIdentity(identityAddressResolution(wid, aliases, deliveryChatId));
}
