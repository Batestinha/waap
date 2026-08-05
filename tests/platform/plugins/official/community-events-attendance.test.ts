import { describe, expect, it, vi } from 'vitest';
import {
  eventSubgroupAttendeeCoverage
} from '../../../../src/plugins/official/community-events/attendance';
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
