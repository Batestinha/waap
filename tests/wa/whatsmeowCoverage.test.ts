import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../src/platform/config/runtimeConfig';
import {
  TRANSPORT_LIFECYCLE_METHOD_NAME_SET,
  TRANSPORT_METHOD_NAMES,
  UNSERVED_TRANSPORT_METHOD_NAMES,
  WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES,
  WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAME_SET,
  WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAMES,
  transportMethodOwnerProviderId,
  type TransportMethodName
} from '../../src/platform/transport/capabilities';
import { transportProviderMetadata } from '../../src/platform/transport/providerRegistry';
import { WhatsmeowRpcAdapter } from '../../src/platform/transport/whatsmeowRpcAdapter';

/**
 * Every operation Baileys served, frozen when it was removed (12-09): its feature list before R1 moved the community,
 * catalog and group-history operations to whatsmeow (capabilities.ts at 1bc47ea63).
 */
const BAILEYS_SERVED_METHOD_NAMES = [
  'getBusinessCatalog', 'operateCommunitySuggestions', 'start', 'stop', 'requestPairingCode', 'unpair', 'sendText',
  'sendPoll', 'getChatMessages', 'canSendGroupHistoryBundle', 'sendGroupHistoryBundle', 'addParticipantsWithHistory',
  'sendMedia', 'sendDocument', 'downloadMedia', 'downloadProfilePicture', 'deleteMessage', 'getCurrentBotWid',
  'setAccountDisplayName', 'getKnownGroups', 'listCommunityGroupSuggestions', 'rejectCommunityGroupSuggestion',
  'getKnownContacts', 'isKnownContact', 'createGroup', 'createCommunitySubgroupCandidate', 'createCommunity',
  'getGroupParticipants', 'getGroupCapabilities', 'addParticipant', 'removeParticipant', 'promoteParticipant',
  'demoteParticipant', 'setGroupMemberTag', 'approveMembershipRequest', 'rejectMembershipRequest',
  'setCommunityMemberAddEveryoneAllowed', 'setCommunityGroupCreateEveryoneAllowed', 'setGroupSubject',
  'setGroupPicture', 'deleteGroupPicture', 'getGroupInviteCode', 'revokeGroupInvite', 'probeCommunitySubgroupLink',
  'rearmNeverAttemptedCommunitySubgroupLink', 'linkCommunityGroup', 'unlinkCommunityGroup', 'leaveGroup',
  'sendScheduledEvent'
] as const satisfies readonly TransportMethodName[];

/**
 * No loss of function without Baileys: whatsmeow serves every operation Baileys served, and really
 * implements each one it serves (none answers "does not support").
 */
describe('whatsmeow covers every operation Baileys served', () => {
  it('serves every operation Baileys served', () => {
    const missing = BAILEYS_SERVED_METHOD_NAMES.filter((name) => !WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAME_SET.has(name));
    expect(missing).toEqual([]);
  });

  it('is the only transport: one list, every routed method but the unserved ones, all owned by whatsmeow', () => {
    expect(WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAMES).toBe(WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES);
    expect(UNSERVED_TRANSPORT_METHOD_NAMES).toEqual(['getPrivateProbeStatuses']);
    const unserved = new Set<TransportMethodName>(UNSERVED_TRANSPORT_METHOD_NAMES);
    expect([...WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES]).toEqual(TRANSPORT_METHOD_NAMES.filter((name) => !unserved.has(name)));
    for (const name of WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES) {
      expect(transportMethodOwnerProviderId(name), name).toBe('whatsmeow');
    }
    expect(transportMethodOwnerProviderId('getPrivateProbeStatuses')).toBeUndefined();
    expect(transportProviderMetadata('whatsmeow')?.capabilities).toBe(WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES);
    expect(transportProviderMetadata('baileys')).toBeUndefined();
  });

  it('implements every operation it serves', async () => {
    const daemonReached = new Error('reached the daemon');
    const fetchImpl = vi.fn<typeof fetch>(async () => { throw daemonReached; });
    const adapter = new WhatsmeowRpcAdapter({
      WHATSAPP_ACCOUNT_ID: 'coverage', WA_PAIRING_PHONE_NUMBER: '', WA_WHATSMEOW_COMMAND: 'whatsmeow'
    } as unknown as AppConfig, { spawnDaemon: false, fetchImpl, baseUrl: 'http://127.0.0.1:32145', legacyCommunityLedgerDirectory: '' });
    const unsupported: string[] = [];
    for (const name of WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAMES) {
      if (TRANSPORT_LIFECYCLE_METHOD_NAME_SET.has(name)) continue;
      const method = (adapter as unknown as Record<string, unknown>)[name];
      if (typeof method !== 'function') {
        unsupported.push(`${name} (missing)`);
        continue;
      }
      // Arguments only need to get past the method's own entry; a validation error is fine.
      const args = ['120363000000000001@g.us', '120363000000000002@g.us', {}, {}, {}];
      const failure = await Promise.resolve()
        .then(() => (method as (...values: unknown[]) => unknown).apply(adapter, args))
        .then(() => undefined, (error: unknown) => error);
      if (failure instanceof Error && /does not support/.test(failure.message)) unsupported.push(name);
    }
    expect(unsupported).toEqual([]);
  });
});
