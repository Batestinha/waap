import { describe, expect, it, vi } from 'vitest';
import { executeVerifiedAdminRoleMutation } from '../src/runtime/accountRuntime/adminRoleMutation';
import type { GroupParticipant } from '../src/platform/transport/transportTypes';

describe('admin role mutation verification', () => {
  it('reports a partial demote when WhatsApp leaves one participant as admin', async () => {
    const participants = new Map<string, GroupParticipant>([
      ['ok@c.us', participant('ok@c.us', true, 'OK User')],
      ['ignored@c.us', participant('ignored@c.us', true, 'Ignored User')]
    ]);
    const transport = {
      demoteParticipant: vi.fn(async (_chatId: string, participantWid: string) => {
        if (participantWid === 'ok@c.us') {
          participants.set(participantWid, participant(participantWid, false, 'OK User'));
        }
      }),
      promoteParticipant: vi.fn(async () => undefined),
      getGroupParticipants: vi.fn(async () => [...participants.values()])
    };

    const result = await executeVerifiedAdminRoleMutation({
      transport,
      chatId: 'group@g.us',
      controlId: 'native.group.admins.demote',
      participantWids: ['ok@c.us', 'ignored@c.us'],
      operation: 'demote',
      verifyAttempts: 1,
      verifyDelayMs: 0
    });

    expect(result.status).toBe('partial');
    expect(result.succeededCount).toBe(1);
    expect(result.failedCount).toBe(1);
    expect(result.results).toEqual([
      expect.objectContaining({ participantWid: 'ok@c.us', status: 'succeeded', displayName: 'OK User', currentAdmin: false }),
      expect.objectContaining({
        participantWid: 'ignored@c.us',
        status: 'failed',
        displayName: 'Ignored User',
        currentAdmin: true,
        message: 'Participant is still a group admin after demote.'
      })
    ]);
    expect(transport.demoteParticipant).toHaveBeenCalledTimes(2);
  });

  it('continues mutating remaining participants after a per-target failure', async () => {
    const participants = new Map<string, GroupParticipant>([
      ['throws@c.us', participant('throws@c.us', true)],
      ['ok@c.us', participant('ok@c.us', true)]
    ]);
    const transport = {
      demoteParticipant: vi.fn(async (_chatId: string, participantWid: string) => {
        if (participantWid === 'throws@c.us') {
          throw new Error('not authorized');
        }
        participants.set(participantWid, participant(participantWid, false));
      }),
      promoteParticipant: vi.fn(async () => undefined),
      getGroupParticipants: vi.fn(async () => [...participants.values()])
    };

    const result = await executeVerifiedAdminRoleMutation({
      transport,
      chatId: 'group@g.us',
      controlId: 'native.group.admins.demote',
      participantWids: ['throws@c.us', 'ok@c.us'],
      operation: 'demote',
      verifyAttempts: 1,
      verifyDelayMs: 0
    });

    expect(result.status).toBe('partial');
    expect(result.results).toEqual([
      expect.objectContaining({
        participantWid: 'throws@c.us',
        status: 'failed',
        message: 'Demote request failed: not authorized'
      }),
      expect.objectContaining({ participantWid: 'ok@c.us', status: 'succeeded', currentAdmin: false })
    ]);
    expect(transport.demoteParticipant).toHaveBeenCalledTimes(2);
  });

  it('reports failed when no requested admin role changes verify', async () => {
    const participants = new Map<string, GroupParticipant>([
      ['ignored@c.us', participant('ignored@c.us', true)]
    ]);
    const transport = {
      demoteParticipant: vi.fn(async () => undefined),
      promoteParticipant: vi.fn(async () => undefined),
      getGroupParticipants: vi.fn(async () => [...participants.values()])
    };

    const result = await executeVerifiedAdminRoleMutation({
      transport,
      chatId: 'group@g.us',
      controlId: 'native.group.admins.demote',
      participantWids: ['ignored@c.us'],
      operation: 'demote',
      verifyAttempts: 1,
      verifyDelayMs: 0
    });

    expect(result.status).toBe('failed');
    expect(result.failedCount).toBe(1);
    expect(result.results[0]).toEqual(expect.objectContaining({
      participantWid: 'ignored@c.us',
      status: 'failed',
      message: 'Participant is still a group admin after demote.'
    }));
  });
});

function participant(wid: string, isAdmin: boolean, displayName?: string): GroupParticipant {
  return {
    wid,
    ...(displayName ? { displayName } : {}),
    isAdmin,
    isSuperAdmin: false
  };
}
