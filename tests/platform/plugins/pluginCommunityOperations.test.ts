import { describe, expect, it, vi } from 'vitest';
import { createPluginCommunityOperations } from '../../../src/platform/pluginRuntime/runtime/pluginCommunityOperations';

describe('PluginCommunityOperations', () => {
  it('archives recent chat history before deleting a group for all members', async () => {
    const calls: string[] = [];
    const archiveReplay = {
      chatId: 'event-group@g.us',
      fetched: 2,
      considered: 2,
      archived: 2,
      skipped: 0,
      skippedReasons: {}
    };
    const ops = createPluginCommunityOperations({
      db: {} as never,
      botProfileId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(async () => ({ scopeIds: ['scope-1'] })),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: {
        detach: vi.fn(async () => {
          calls.push('detach');
          return 1;
        }),
        markLeft: vi.fn(async () => {
          calls.push('markLeft');
        })
      } as never,
      transport: {
        getCurrentBotWid: vi.fn(async () => 'bot@c.us'),
        getGroupParticipants: vi.fn(async () => {
          calls.push('participants');
          return [
            { wid: 'bot@c.us', isAdmin: true, isSuperAdmin: false },
            { wid: 'alice@c.us', isAdmin: false, isSuperAdmin: false }
          ];
        }),
        removeParticipant: vi.fn(async () => {
          calls.push('remove');
        }),
        leaveGroup: vi.fn(async () => {
          calls.push('leave');
        })
      } as never,
      chatArchive: {
        replayChatHistoryIfEligible: vi.fn(async () => {
          calls.push('archive');
          return archiveReplay;
        })
      } as never
    });

    await expect(ops.deleteGroupForAllMembers({
      scopeId: 'scope-1',
      chatId: 'event-group@g.us',
      reason: 'event cleanup'
    })).resolves.toMatchObject({
      chatId: 'event-group@g.us',
      removedWids: ['alice@c.us'],
      failedRemovals: [],
      archiveReplay,
      left: true,
      detached: true
    });
    expect(calls).toEqual(['archive', 'participants', 'remove', 'leave', 'detach', 'markLeft']);
  });

  it('does not mutate group membership when archive replay fails', async () => {
    const getGroupParticipants = vi.fn();
    const removeParticipant = vi.fn();
    const leaveGroup = vi.fn();
    const ops = createPluginCommunityOperations({
      db: {} as never,
      botProfileId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(async () => ({ scopeIds: [] })),
        setChatArchivePolicy: vi.fn(async (policy) => policy)
      } as never,
      groups: {
        detach: vi.fn(),
        markLeft: vi.fn()
      } as never,
      transport: {
        getCurrentBotWid: vi.fn(async () => 'bot@c.us'),
        getGroupParticipants,
        removeParticipant,
        leaveGroup
      } as never,
      chatArchive: {
        replayChatHistoryIfEligible: vi.fn(async () => {
          throw new Error('archive unavailable');
        })
      } as never
    });

    await expect(ops.deleteGroupForAllMembers({
      scopeId: 'scope-1',
      chatId: 'event-group@g.us'
    })).rejects.toThrow('archive unavailable');
    expect(getGroupParticipants).not.toHaveBeenCalled();
    expect(removeParticipant).not.toHaveBeenCalled();
    expect(leaveGroup).not.toHaveBeenCalled();
  });

  it('does not leave or detach a group when participant removal partially fails', async () => {
    const leaveGroup = vi.fn();
    const detach = vi.fn();
    const markLeft = vi.fn();
    const ops = createPluginCommunityOperations({
      db: {} as never,
      botProfileId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(async () => ({ scopeIds: ['scope-1'] })),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: {
        detach,
        markLeft
      } as never,
      transport: {
        getCurrentBotWid: vi.fn(async () => 'bot@c.us'),
        getGroupParticipants: vi.fn(async () => [
          { wid: 'bot@c.us', isAdmin: true, isSuperAdmin: false },
          { wid: 'alice@c.us', isAdmin: false, isSuperAdmin: false },
          { wid: 'bob@c.us', isAdmin: false, isSuperAdmin: false }
        ]),
        removeParticipant: vi.fn(async (_chatId: string, wid: string) => {
          if (wid === 'bob@c.us') {
            throw new Error('cannot remove bob');
          }
        }),
        leaveGroup
      } as never,
      chatArchive: {
        replayChatHistoryIfEligible: vi.fn(async () => ({
          chatId: 'event-group@g.us',
          fetched: 1,
          considered: 1,
          archived: 1,
          skipped: 0,
          skippedReasons: {}
        }))
      } as never
    });

    await expect(ops.deleteGroupForAllMembers({
      scopeId: 'scope-1',
      chatId: 'event-group@g.us'
    })).resolves.toMatchObject({
      removedWids: ['alice@c.us'],
      failedRemovals: [{ wid: 'bob@c.us', reason: 'cannot remove bob' }],
      left: false,
      detached: false
    });
    expect(leaveGroup).not.toHaveBeenCalled();
    expect(detach).not.toHaveBeenCalled();
    expect(markLeft).not.toHaveBeenCalled();
  });
});
