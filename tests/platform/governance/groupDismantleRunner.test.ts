import { describe, expect, it, vi } from 'vitest';
import { dismantleManagedGroupWithArchiveReplay } from '../../../src/platform/governance/groups/groupDismantleRunner';
import { TransportGroupNotFoundError } from '../../../src/platform/transport/transportErrors';
import { IdentityAddressTestDouble } from '../../identityAddressTestDouble';

describe('dismantleManagedGroupWithArchiveReplay', () => {
  it('records a zero-work archive replay when the WhatsApp group is already absent', async () => {
    const replayChatHistoryIfEligible = vi.fn();
    const markLeft = vi.fn(async () => 1);
    const getKnownGroups = vi.fn();
    const transport = {
      getGroupMetadataSnapshot: vi.fn(async () => {
        throw new TransportGroupNotFoundError();
      }),
      getKnownGroups
    };

    await expect(dismantleManagedGroupWithArchiveReplay({
      config: { CHAT_ARCHIVE_RETENTION_DAYS: 90 },
      runtimeConfig: {
        chatArchivePolicy: vi.fn(async () => ({ scopeIds: ['scope-1'] })),
        setChatArchivePolicy: vi.fn()
      } as never,
      chatArchive: { replayChatHistoryIfEligible } as never,
      groups: { markLeft },
      transport: transport as never,
      identityAddresses: new IdentityAddressTestDouble(),
      chatId: 'missing@g.us',
      scopeId: 'scope-1'
    })).resolves.toMatchObject({
      chatId: 'missing@g.us',
      alreadyAbsent: true,
      archiveReplay: {
        chatId: 'missing@g.us',
        notRunReason: 'group_not_found',
        fetched: 0,
        considered: 0,
        archived: 0,
        skipped: 0,
        skippedReasons: {}
      },
      managementMarkedLeft: true
    });

    expect(replayChatHistoryIfEligible).not.toHaveBeenCalled();
    expect(getKnownGroups).not.toHaveBeenCalled();
    expect(markLeft).toHaveBeenCalledWith('missing@g.us');
  });
});
