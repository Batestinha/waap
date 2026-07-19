import { describe, expect, it, vi } from 'vitest';
import type { PluginAction } from '../../../../src/platform/pluginRuntime/runtime/pluginActionTypes';
import type { PluginParticipantChangeEvent } from '../../../../src/platform/pluginRuntime/types';
import { createAddressBookSyncHooks } from '../../../../src/plugins/official/address-book-sync/hooks';
import { addressBookSyncManifest } from '../../../../src/plugins/official/address-book-sync/manifest';
import { parseAddressBookSyncConfig } from '../../../../src/plugins/official/address-book-sync/config';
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

  it('saves unknown joining members with participant display names', async () => {
    const hooks = createAddressBookSyncHooks(runtimeContext({
      pluginId: addressBookSyncManifest.pluginId,
      manifest: addressBookSyncManifest,
      config: { enabled: true },
      getGroupParticipants: vi.fn(async () => [
        { wid: 'member@lid', displayName: 'Ana Rocha', isAdmin: false, isSuperAdmin: false }
      ]),
      isKnownContact: vi.fn(async () => false),
      resolvePrivateRecipient: vi.fn(async () => ({
        originalWid: 'member@lid',
        chatId: '351900000001@c.us',
        deliveryChatIds: ['351900000001@c.us'],
        canonicalWid: '351900000001@c.us',
        aliases: ['member@lid', '351900000001@c.us'],
        dedupeKey: 'identity:member'
      }))
    }));

    await expect(hookActions(hooks.onParticipantChange?.(participantEvent({ affectedWids: ['member@lid'] })))).resolves.toEqual([
      {
        type: 'contact.saveToAddressBook',
        wid: '351900000001@c.us',
        displayName: 'Ana Rocha (Escalada)',
        sourceGroupWid: 'group@g.us',
        reason: 'official.address-book-sync'
      }
    ]);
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

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent({ affectedWids: ['new@c.us'] })));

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
      affectedWids: ['known@c.us', 'new@c.us']
    })));
    const second = await hookActions(hooks.onParticipantChange?.(participantEvent({
      affectedWids: ['new@c.us']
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
    affectedWids: ['new@c.us'],
    action: 'join',
    ...overrides
  };
}
