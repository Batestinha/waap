import { describe, expect, it, vi } from 'vitest';
import { identityAddressResolution } from '../../../identityAddressTestDouble';
import type { PluginAction } from '../../../../.cache/official-plugin-tests/address-book-sync/node_modules/@wabs/plugin-sdk/dist/actions';
import type { PluginParticipantChangeEvent } from '../../../../.cache/official-plugin-tests/address-book-sync/node_modules/@wabs/plugin-sdk/dist/hooks';
import { createAddressBookSyncHooks } from '../../../../.cache/official-plugin-tests/address-book-sync/src/hooks';
import { addressBookSyncManifest } from '../../../../.cache/official-plugin-tests/address-book-sync/src/manifest';
import { parseAddressBookSyncConfig } from '../../../../.cache/official-plugin-tests/address-book-sync/src/config';
import {
  planAddressBookSync,
  selectAddressBookContactName
} from '../../../../.cache/official-plugin-tests/address-book-sync/src/sync';
import {
  findAddressBookSyncRepairCandidates,
  historicalAddressBookContactSaveAuditSchema,
  historicalPhoneFallbackSuffix,
  planAddressBookSyncRepairs
} from '../../../../.cache/official-plugin-tests/address-book-sync/src/repair';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { pluginParticipantIdentity } from '../../../../src/platform/pluginRuntime/runtime/pluginParticipantIdentity';
import { historicalHookContext as runtimeContext } from './testUtils';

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
    const getUserProfileNames = vi.fn(async () => []);
    const hooks = createAddressBookSyncHooks(runtimeContext({
      pluginId: addressBookSyncManifest.pluginId,
      manifest: addressBookSyncManifest,
      config: { enabled: false },
      getUserProfileNames,
      isKnownContact: vi.fn(async () => false)
    }));

    await expect(hooks.onParticipantChange?.(participantEvent())).resolves.toBeUndefined();
    expect(getUserProfileNames).not.toHaveBeenCalled();
  });

  it('uses the boundary-resolved actor identity for scoped configuration', async () => {
    const configFor = vi.fn().mockResolvedValue({ enabled: false });
    const hooks = createAddressBookSyncHooks(runtimeContext({
      pluginId: addressBookSyncManifest.pluginId,
      manifest: addressBookSyncManifest,
      configFor
    }));

    await expect(hooks.onParticipantChange?.(participantEvent({
      actorIdentity: participantIdentity('351900000099@c.us')
    }))).resolves.toBeUndefined();

    expect(configFor).toHaveBeenCalledWith('scope-1', 'identity:351900000099@c.us');
  });

  it('prefers the push name over the username and never uses a participant display name', async () => {
    const isKnownContact = vi.fn(async () => false);
    const getUserProfileNames = vi.fn(async () => [{
      wid: '351900000001@c.us',
      pushName: 'Ana Rocha',
      username: 'ana'
    }]);
    const hooks = createAddressBookSyncHooks(runtimeContext({
      pluginId: addressBookSyncManifest.pluginId,
      manifest: addressBookSyncManifest,
      config: { enabled: true },
      getGroupParticipants: vi.fn(async () => [{
        wid: '351900000001@c.us',
        displayName: 'Wrong Display Name',
        isAdmin: false,
        isSuperAdmin: false
      }]),
      getUserProfileNames,
      isKnownContact
    }));

    await expect(hookActions(hooks.onParticipantChange?.(participantEvent({
      affectedIdentities: [participantIdentity('351900000001@c.us')]
    })))).resolves.toEqual([{
      type: 'contact.saveToAddressBook',
      wid: '351900000001@c.us',
      contactName: 'Ana Rocha (Escalada)',
      sourceGroupWid: 'group@g.us',
      reason: 'official.address-book-sync'
    }]);
    expect(getUserProfileNames).toHaveBeenCalledWith(['351900000001@c.us']);
    expect(isKnownContact).toHaveBeenCalledWith('351900000001@c.us');
  });

  it('uses a normalized username when the push name is unavailable', async () => {
    expect(selectAddressBookContactName({
      wid: '351900000002@c.us',
      pushName: '   ',
      username: '@@ana'
    }, '351900000002')).toEqual({ value: '@ana', source: 'username' });
  });

  it('uses the E.164-style phone number only when push name and username are unavailable', async () => {
    const hooks = createAddressBookSyncHooks(runtimeContext({
      pluginId: addressBookSyncManifest.pluginId,
      manifest: addressBookSyncManifest,
      config: { enabled: true },
      getUserProfileNames: vi.fn(async () => [{ wid: '351900000003@c.us' }]),
      isKnownContact: vi.fn(async () => false)
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent({
      affectedIdentities: [participantIdentity('351900000003@c.us')]
    })));

    expect(actions).toMatchObject([{
      type: 'contact.saveToAddressBook',
      wid: '351900000003@c.us',
      contactName: '+351900000003 (Escalada)'
    }]);
  });

  it('recognizes only historical phone fallback names as repair candidates', () => {
    expect(historicalPhoneFallbackSuffix(
      '351900000003@c.us (Escalada)',
      '351900000003@c.us'
    )).toBe('(Escalada)');
    expect(historicalPhoneFallbackSuffix(
      '+351900000003 Hiking Group',
      '351900000003@s.whatsapp.net'
    )).toBe('Hiking Group');
    expect(historicalPhoneFallbackSuffix(
      'Ana Rocha (Escalada)',
      '351900000003@c.us'
    )).toBeUndefined();
    expect(historicalAddressBookContactSaveAuditSchema.safeParse({
      pluginId: addressBookSyncManifest.pluginId,
      actionType: 'contact.saveToAddressBook',
      action: {
        type: 'contact.saveToAddressBook',
        wid: '351900000003@c.us',
        contactName: 'Ana Rocha (Escalada)'
      }
    }).success).toBe(false);
  });

  it('repairs only an unchanged plugin-saved phone fallback and preserves its historical suffix', () => {
    const auditRows = [
      historicalSaveAudit('audit-1', '351900000040@c.us', '351900000040@c.us Hiking Club'),
      historicalSaveAudit('audit-2', '351900000041@c.us', '+351900000041 (Escalada)'),
      historicalSaveAudit('audit-3', '351900000042@c.us', 'Already Named (Escalada)')
    ];
    const discovery = findAddressBookSyncRepairCandidates({
      auditRows,
      knownContacts: [
        { wid: '351900000040@s.whatsapp.net', displayName: '351900000040@c.us Hiking Club' },
        { wid: '351900000041@c.us', displayName: 'Manually Renamed' },
        { wid: '351900000042@c.us', displayName: 'Already Named (Escalada)' }
      ]
    });

    expect(discovery.candidates).toEqual([
      expect.objectContaining({ auditId: 'audit-1', suffix: 'Hiking Club' })
    ]);
    expect(discovery.preliminaryResults).toEqual([
      expect.objectContaining({ auditId: 'audit-2', reason: 'contact-name-changed' })
    ]);
    expect(discovery.nonPhoneFallbackCount).toBe(1);

    const plan = planAddressBookSyncRepairs({
      candidates: discovery.candidates,
      preliminaryResults: discovery.preliminaryResults,
      profiles: [{ wid: '351900000040@c.us', pushName: 'Ana', username: 'ana' }],
      dryRun: true
    });

    expect(plan.repairs).toEqual([
      expect.objectContaining({
        contactName: 'Ana Hiking Club',
        nameSource: 'push-name'
      })
    ]);
    expect(plan.results).toContainEqual(expect.objectContaining({
      auditId: 'audit-1',
      status: 'would_repair',
      contactName: 'Ana Hiking Club',
      nameSource: 'push-name'
    }));
  });

  it('audits a skip when none of the three allowed name sources is available', async () => {
    const hooks = createAddressBookSyncHooks(runtimeContext({
      pluginId: addressBookSyncManifest.pluginId,
      manifest: addressBookSyncManifest,
      config: { enabled: true },
      getUserProfileNames: vi.fn(async () => [{ wid: 'member@lid' }]),
      isKnownContact: vi.fn(async () => false)
    }));

    await expect(hookActions(hooks.onParticipantChange?.(participantEvent({
      affectedIdentities: [participantIdentity('member@lid')]
    })))).resolves.toEqual([
      expect.objectContaining({
        type: 'audit.record',
        action: 'address-book-sync.skipped',
        metadataJson: { reason: 'profile-name-unavailable' }
      })
    ]);
  });

  it('skips known contacts and duplicate participant events', async () => {
    const isKnownContact = vi.fn(async (wid: string) => wid === '351900000010@c.us');
    const getUserProfileNames = vi.fn(async (wids: string[]) => wids.map((wid) => ({
      wid,
      pushName: wid === '351900000010@c.us' ? 'Known' : 'New'
    })));
    const hooks = createAddressBookSyncHooks(runtimeContext({
      pluginId: addressBookSyncManifest.pluginId,
      manifest: addressBookSyncManifest,
      config: { enabled: true },
      getUserProfileNames,
      isKnownContact
    }));

    const first = await hookActions(hooks.onParticipantChange?.(participantEvent({
      affectedIdentities: [
        participantIdentity('351900000010@c.us'),
        participantIdentity('351900000011@c.us')
      ]
    })));
    const second = await hookActions(hooks.onParticipantChange?.(participantEvent({
      affectedIdentities: [participantIdentity('351900000011@c.us')]
    })));

    expect(first).toEqual([
      expect.objectContaining({
        type: 'audit.record',
        action: 'address-book-sync.skipped',
        metadataJson: { reason: 'known-contact' }
      }),
      expect.objectContaining({
        type: 'contact.saveToAddressBook',
        wid: '351900000011@c.us',
        contactName: 'New (Escalada)'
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
    const getUserProfileNames = vi.fn(async () => []);
    const hooks = createAddressBookSyncHooks(runtimeContext({
      pluginId: addressBookSyncManifest.pluginId,
      manifest: addressBookSyncManifest,
      config: { enabled: true },
      getUserProfileNames,
      isKnownContact: vi.fn(async () => false)
    }));

    await expect(hooks.onParticipantChange?.(participantEvent({ action: 'membership_request' }))).resolves.toBeUndefined();
    expect(getUserProfileNames).not.toHaveBeenCalled();
  });

  it('plans backfill saves in one profile-name batch without mutating dedupe during dry-run', async () => {
    const ephemeralStore = new MemoryPluginEphemeralStore(addressBookSyncManifest.pluginId);
    const getUserProfileNames = vi.fn(async () => [
      { wid: '351900000020@c.us', pushName: 'Ana Rocha', username: 'ana' },
      { wid: '351900000021@c.us', username: 'bea' }
    ]);
    const input = {
      runtime: {
        ephemeralStore,
        resolveIdentityAddress: vi.fn(async (wid: string) => identityAddressResolution(wid)),
        getUserProfileNames,
        isKnownContact: vi.fn(async () => false)
      },
      target: {
        scopeId: 'scope-1',
        chatId: 'group@g.us',
        participantAction: 'backfill'
      },
      config: parseAddressBookSyncConfig({ enabled: true }),
      targetIdentities: [
        participantIdentity('351900000020@c.us'),
        participantIdentity('351900000021@c.us')
      ]
    };

    const dryRun = await planAddressBookSync({ ...input, dryRun: true });
    const run = await planAddressBookSync(input);

    expect(dryRun.actions).toEqual([]);
    expect(dryRun.results).toEqual([
      expect.objectContaining({ contactName: 'Ana Rocha (Escalada)', nameSource: 'push-name' }),
      expect.objectContaining({ contactName: '@bea (Escalada)', nameSource: 'username' })
    ]);
    expect(dryRun.summary).toMatchObject({ scanned: 2, wouldSave: 2, saveRequests: 0, skipped: 0 });
    expect(run.actions).toEqual([
      expect.objectContaining({
        type: 'contact.saveToAddressBook',
        wid: '351900000020@c.us',
        contactName: 'Ana Rocha (Escalada)'
      }),
      expect.objectContaining({
        type: 'contact.saveToAddressBook',
        wid: '351900000021@c.us',
        contactName: '@bea (Escalada)'
      })
    ]);
    expect(run.summary).toMatchObject({ scanned: 2, wouldSave: 0, saveRequests: 2, skipped: 0 });
    expect(getUserProfileNames).toHaveBeenNthCalledWith(1, ['351900000020@c.us', '351900000021@c.us']);
  });

  it('skips known contacts and bot aliases during backfill planning', async () => {
    const plan = await planAddressBookSync({
      runtime: {
        ephemeralStore: new MemoryPluginEphemeralStore(addressBookSyncManifest.pluginId),
        resolveIdentityAddress: vi.fn(async (wid: string) => identityAddressResolution(wid)),
        getUserProfileNames: vi.fn(async (wids: string[]) => wids.map((wid) => ({ wid, pushName: 'Profile' }))),
        isKnownContact: vi.fn(async (wid: string) => wid === '351900000030@c.us')
      },
      target: {
        scopeId: 'scope-1',
        chatId: 'group@g.us',
        participantAction: 'backfill'
      },
      config: parseAddressBookSyncConfig({ enabled: true }),
      targetIdentities: [
        participantIdentity('351900000030@c.us'),
        participantIdentity('351900000031@c.us'),
        participantIdentity('351900000032@c.us')
      ],
      botIdentityIds: [participantIdentity('351900000031@c.us').identityId]
    });

    expect(plan.actions).toEqual([
      expect.objectContaining({
        type: 'contact.saveToAddressBook',
        wid: '351900000032@c.us',
        contactName: 'Profile (Escalada)'
      })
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
    affectedIdentities: [participantIdentity('351900000003@c.us')],
    botIdentityIds: [],
    action: 'join',
    ...overrides
  };
}

function participantIdentity(wid: string, aliases: string[] = [wid], deliveryChatId = aliases[0] ?? wid) {
  return pluginParticipantIdentity(identityAddressResolution(wid, aliases, deliveryChatId));
}

function historicalSaveAudit(id: string, wid: string, displayName: string) {
  return {
    id,
    groupId: 'group-1',
    targetJson: {
      pluginId: addressBookSyncManifest.pluginId,
      actionType: 'contact.saveToAddressBook',
      action: {
        type: 'contact.saveToAddressBook',
        wid,
        displayName,
        sourceGroupWid: 'group@g.us'
      }
    }
  };
}
