import { describe, expect, it, vi } from 'vitest';
import {
  eventSubgroupAttendeeCoverage
} from '../../../../.cache/official-plugin-tests/community-events/src/attendance';
import {
  eventAttendanceLifecycleRequest,
  preflightEventAttendanceLifecycle
} from '../../../../.cache/official-plugin-tests/community-events/src/attendanceLifecycle';
import { EVENTS_PLUGIN_ID } from '../../../../.cache/official-plugin-tests/community-events/src/manifest';
import type { PollAssistantLifecycleEnsureInput } from '../../../../.cache/official-plugin-tests/poll-assistant/src/lifecycleServiceApi';
import { identityAddressResolution } from '../../../identityAddressTestDouble';

function address(wid: string, identityId: string, aliases: string[] = [wid]) {
  return {
    ...identityAddressResolution(wid, aliases),
    identityId
  };
}

describe('community-events attendee identity coverage', () => {
  it('classifies live members and pending invites by authoritative identity ID', async () => {
    const resolutions = new Map([
      ['351100000001@c.us', address('351100000001@c.us', 'identity-alice')],
      ['alice@lid', address('alice@lid', 'identity-alice')],
      ['351100000002@c.us', address('351100000002@c.us', 'identity-bob')],
      ['bob@lid', address('bob@lid', 'identity-bob')],
      ['charlie@lid', address('charlie@lid', 'identity-charlie')]
    ]);
    const resolveIdentityAddress = vi.fn(async (wid: string) => {
      const resolution = resolutions.get(wid);
      if (!resolution) throw new Error(`Unexpected address ${wid}`);
      return resolution;
    });

    await expect(eventSubgroupAttendeeCoverage({
      getGroupParticipants: vi.fn().mockResolvedValue([
        { wid: '351100000001@c.us', isAdmin: false, isSuperAdmin: false }
      ]),
      resolveIdentityAddress
    }, 'event@g.us', [
      'charlie@lid',
      'alice@lid',
      'bob@lid',
      'alice@lid',
      '351100000001@c.us'
    ], {
      '351100000002@c.us': {
        isGroupCreator: false,
        isInviteV4Sent: true
      }
    })).resolves.toEqual({
      presentAttendeeWids: ['alice@lid'],
      pendingInviteWids: ['bob@lid'],
      missingAttendeeWids: ['charlie@lid']
    });

    expect(resolveIdentityAddress).toHaveBeenCalledTimes(5);
    expect(resolveIdentityAddress.mock.calls.map(([wid]) => wid).sort()).toEqual([
      '351100000001@c.us',
      '351100000002@c.us',
      'alice@lid',
      'bob@lid',
      'charlie@lid'
    ]);
  });

  it('does not treat overlapping alias arrays as an identity match', async () => {
    const resolveIdentityAddress = vi.fn(async (wid: string) => wid === 'actual@c.us'
      ? address(wid, 'identity-actual', ['actual@c.us', 'shared@lid'])
      : address(wid, 'identity-claimant', ['claimant@lid', 'actual@c.us', 'shared@lid']));

    await expect(eventSubgroupAttendeeCoverage({
      getGroupParticipants: vi.fn().mockResolvedValue([
        { wid: 'actual@c.us', isAdmin: false, isSuperAdmin: false }
      ]),
      resolveIdentityAddress
    }, 'event@g.us', ['claimant@lid'])).resolves.toEqual({
      presentAttendeeWids: [],
      pendingInviteWids: [],
      missingAttendeeWids: ['claimant@lid']
    });
  });

});

describe('community-events Poll Assistant attendance contract', () => {
  const request = eventAttendanceLifecycleRequest({
    eventId: 'evt-contract',
    generation: 3,
    groupWid: 'announce@g.us',
    question: 'Will you attend?',
    options: [
      { id: 'going', label: 'Going', responseClassId: 'attending' },
      { id: 'not-going', label: 'Not going', responseClassId: 'not-attending' }
    ],
    allowMultipleAnswers: false,
    closeAt: '2026-08-31T20:00:00.000Z'
  });

  it('builds a stable source-owned named survey with exact Event wording and options', () => {
    expect(request).toEqual({
      groupWid: 'announce@g.us',
      sourceIdempotencyKey: 'community-events:attendance:evt-contract:3',
      presentationOwner: 'source_plugin',
      definition: {
        schemaVersion: 1,
        id: 'community-events:attendance:evt-contract:3',
        purpose: 'measure',
        question: 'Will you attend?',
        options: [
          { id: 'going', label: 'Going', ordinal: 1 },
          { id: 'not-going', label: 'Not going', ordinal: 2 }
        ],
        closing: {
          kind: 'deadline',
          deadline: { mode: 'at', closesAt: '2026-08-31T20:00:00.000Z' }
        },
        quorum: { kind: 'none' },
        electorate: { kind: 'members_at_publication' },
        ballotDelivery: 'group',
        voterDisclosure: 'named',
        rule: { kind: 'distribution', allowMultipleAnswers: false }
      }
    });
  });

  it('fails before persistence when the lifecycle service is missing or the key conflicts', async () => {
    const caller = {
      scopeId: 'scope-1',
      actorIdentityId: 'identity-organizer',
      groupWid: 'announce@g.us'
    };
    await expect(preflightEventAttendanceLifecycle(caller, request))
      .rejects.toThrow('Poll Assistant lifecycle service is unavailable');

    const wrongGroupCall = vi.fn().mockResolvedValue({
      kind: 'unavailable',
      reason: 'wrong_group'
    });
    await expect(preflightEventAttendanceLifecycle({
      ...caller,
      services: { call: wrongGroupCall } as never
    }, request)).rejects.toThrow('attendance key in another group');

    const conflictingCall = vi.fn().mockResolvedValue({
      ...foundLifecycle(request),
      question: 'A conflicting question'
    });
    await expect(preflightEventAttendanceLifecycle({
      ...caller,
      services: { call: conflictingCall } as never
    }, request)).rejects.toThrow('conflicting Community Events attendance lifecycle');
  });

  it('accepts not-found and exact immutable retries as availability preflights', async () => {
    const call = vi.fn()
      .mockResolvedValueOnce({ kind: 'unavailable', reason: 'not_found' })
      .mockResolvedValueOnce(foundLifecycle(request));
    const caller = {
      services: { call } as never,
      scopeId: 'scope-1',
      actorIdentityId: 'identity-organizer',
      groupWid: 'announce@g.us'
    };
    await expect(preflightEventAttendanceLifecycle(caller, request)).resolves.toEqual({
      kind: 'unavailable',
      reason: 'not_found'
    });
    await expect(preflightEventAttendanceLifecycle(caller, request)).resolves.toMatchObject({
      kind: 'found',
      sourceIdempotencyKey: request.sourceIdempotencyKey
    });
  });
});

function foundLifecycle(request: PollAssistantLifecycleEnsureInput) {
  return {
    kind: 'found' as const,
    sourcePluginId: EVENTS_PLUGIN_ID,
    sourceIdempotencyKey: request.sourceIdempotencyKey,
    organizerIdentityId: 'identity-organizer',
    groupWid: request.groupWid,
    pollId: 'pa-poll',
    roundId: 'pa-round',
    pollStatus: 'active' as const,
    roundStatus: 'open' as const,
    presentationOwner: request.presentationOwner,
    question: request.definition.question,
    allowMultipleAnswers: request.definition.purpose === 'measure'
      && request.definition.rule.kind === 'distribution'
      && request.definition.rule.allowMultipleAnswers,
    pollWaMessageId: 'pa-message',
    closesAt: request.definition.closing.kind === 'deadline'
      && request.definition.closing.deadline.mode === 'at'
      ? request.definition.closing.deadline.closesAt
      : null,
    options: request.definition.options.map(({ id, label, ordinal }) => ({
      id,
      label,
      ordinal
    })),
    snapshot: null,
    snapshotSha256: null
  };
}
