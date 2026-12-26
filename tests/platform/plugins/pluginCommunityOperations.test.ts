import { describe, expect, it, vi } from 'vitest';
import {
  createPluginCommunityOperations as createPluginCommunityOperationsImpl,
  ManagedCommunitySubgroupPreCreateError,
  ManagedCommunitySubgroupProvisioningError,
  type PluginCommunityOperationsDeps
} from '../../../src/platform/pluginRuntime/runtime/pluginCommunityOperations';
import {
  TransportCommunityLinkPreconditionError,
  TransportCommunityLinkError,
  TransportCommunitySubgroupCandidateCreationError,
  TransportCommunitySubgroupPreCreateError,
  TransportGroupNotFoundError
} from '../../../src/platform/transport/transportErrors';
import type { ManagedCommunitySubgroupCreationPolicy } from '../../../packages/plugin-sdk/src/community-operations';

import { buildGroupParticipantIdentityEvidence } from '../../../src/platform/identity/groupParticipantIdentityEvidence';
import type { RequiredGroupCreatorAddResult } from '../../../src/platform/transport/transportTypes';
import { requiredCreatorAddIdempotencyKey } from '../../../src/platform/pluginRuntime/runtime/requiredCommunitySubgroupCreator';
import { IdentityAddressTestDouble } from '../../identityAddressTestDouble';

const CREATOR_EVIDENCE = buildGroupParticipantIdentityEvidence({
  identityId: 'identity:creator',
  canonicalWid: '351900000001@c.us',
  targets: {
    phoneNumberJid: '351900000001@s.whatsapp.net',
    storageJid: '10000000000029@lid'
  },
  correlationWids: ['351900000001@s.whatsapp.net', '10000000000029@lid']
});
const REQUIRED_CREATOR = {
  identityId: CREATOR_EVIDENCE.identityId,
  participantWid: CREATOR_EVIDENCE.targets.phoneNumberJid,
  evidenceDigest: CREATOR_EVIDENCE.evidenceDigest
} as const;

function createPluginCommunityOperations(
  deps: Omit<PluginCommunityOperationsDeps, 'identityAddresses'> & {
    identityAddresses?: Partial<PluginCommunityOperationsDeps['identityAddresses']> | undefined;
  }
) {
  const transport = deps.transport as PluginCommunityOperationsDeps['transport'] & {
    clearCommunityPendingInviteV4Participants?: PluginCommunityOperationsDeps['transport']['clearCommunityPendingInviteV4Participants'];
  };
  transport.clearCommunityPendingInviteV4Participants ??= vi.fn(async (
    childGroupJid: string,
    participantEvidence: Parameters<PluginCommunityOperationsDeps['transport']['clearCommunityPendingInviteV4Participants']>[1]
  ) => ({
    childGroupJid,
    participants: participantEvidence.map((evidence) => ({
      identityId: evidence.identityId,
      requestedWid: evidence.targets.phoneNumberJid,
      observed: { jid: evidence.targets.phoneNumberJid },
      status: 'already_absent' as const
    }))
  }));
  const defaultIdentityAddresses = new IdentityAddressTestDouble([{
    wid: '351900000001@c.us',
    aliases: ['351900000001@c.us', '10000000000029@lid', 'creator@c.us', 'creator@lid'],
    deliveryChatId: '10000000000029@lid',
    identityId: 'identity:creator'
  }]);
  const identityAddresses = Object.assign(defaultIdentityAddresses, deps.identityAddresses ?? {});
  return createPluginCommunityOperationsImpl({
    ...deps,
    db: {
      ...deps.db,
      auditLog: deps.db.auditLog ?? { create: vi.fn(async () => ({})) }
    } as PluginCommunityOperationsDeps['db'],
    identityAddresses,
    transport
  });
}

const defaultCommunitySubgroupCreationPolicy: ManagedCommunitySubgroupCreationPolicy = {
  infoEditPermission: 'admins_only', sendMessagesPermission: 'all_members',
  memberAddPermission: 'all_members', joinApproval: false, disappearingMessages: 'off',
  parentGroupCreatePermission: 'community_admins', parentMemberAddPermission: 'everyone'
};

describe('PluginCommunityOperations', () => {
  it('resolves one exact scoped community and a live joined subgroup suggestion hint', async () => {
    const getGroupMetadataSnapshot = vi.fn(async (chatId: string) => {
      if (chatId === 'current-child@g.us') {
        return {
          chatId,
          linkedParent: 'community@g.us',
          isCommunity: false,
          metadataKeys: ['linkedParent', 'isCommunity'],
          source: 'test'
        };
      }
      if (chatId === 'community@g.us') {
        return {
          chatId,
          isCommunity: true,
          metadataKeys: ['isCommunity'],
          source: 'test'
        };
      }
      return {
        chatId,
        linkedParent: 'other-community@g.us',
        isCommunity: false,
        metadataKeys: ['linkedParent', 'isCommunity'],
        source: 'test'
      };
    });
    const findMany = vi.fn()
      .mockResolvedValueOnce([{ chatId: 'community@g.us' }])
      .mockResolvedValueOnce([
        { chatId: 'stale-child@g.us' },
        { chatId: 'current-child@g.us' }
      ]);
    const getGroupCapabilities = vi.fn(async () => capabilities());
    const ops = createPluginCommunityOperations({
      db: {
        unit: { findFirst: vi.fn(async () => ({ id: 'scope-1' })) },
        botProfile: { findFirst: vi.fn(async () => ({ id: 'scope-1' })) },
        groupRegistry: { findMany }
      } as never,
      whatsAppAccountId: 'profile-1',
      runtimeBindingId: 'runtime-1',
      config: {} as never,
      runtimeConfig: {} as never,
      groups: {} as never,
      transport: { getGroupMetadataSnapshot, getGroupCapabilities } as never,
      chatArchive: {} as never
    });

    await expect(ops.resolveCommunitySuggestionTarget({ unitId: 'scope-1' }))
      .resolves.toEqual({
        communityJid: 'community@g.us',
        joinedSubgroupHintJid: 'current-child@g.us'
      });
    expect(findMany).toHaveBeenNthCalledWith(1, {
      where: {
        runtimeBindingId: 'runtime-1',
        enrollmentStatus: 'ENROLLED',
        topologyCoverageGrants: { some: { enabled: true } },
        coverage: { some: { unitId: 'scope-1', origin: 'ROOT' } }
      },
      orderBy: { chatId: 'asc' },
      select: { chatId: true }
    });
    expect(findMany).toHaveBeenNthCalledWith(2, {
      where: {
        runtimeBindingId: 'runtime-1',
        enrollmentStatus: 'ENROLLED',
        communityMetadata: { is: { linkedParentChatId: 'community@g.us' } }
      },
      orderBy: [{ displayName: 'asc' }, { chatId: 'asc' }],
      select: { chatId: true }
    });
    expect(getGroupMetadataSnapshot).toHaveBeenNthCalledWith(1, 'community@g.us');
    expect(getGroupMetadataSnapshot).toHaveBeenNthCalledWith(2, 'stale-child@g.us');
    expect(getGroupMetadataSnapshot).toHaveBeenNthCalledWith(3, 'current-child@g.us');
    expect(getGroupCapabilities).toHaveBeenNthCalledWith(1, 'community@g.us');
    expect(getGroupCapabilities).toHaveBeenNthCalledWith(2, 'stale-child@g.us');
    expect(getGroupCapabilities).toHaveBeenNthCalledWith(3, 'current-child@g.us');
  });

  it('fails closed when a scope has more than one directly attached enabled community', async () => {
    const getGroupCapabilities = vi.fn();
    const ops = createPluginCommunityOperations({
      db: {
        unit: { findFirst: vi.fn(async () => ({ id: 'scope-1' })) },
        botProfile: { findFirst: vi.fn(async () => ({ id: 'scope-1' })) },
        groupRegistry: {
          findMany: vi.fn(async () => [
            { chatId: 'community-a@g.us' },
            { chatId: 'community-b@g.us' }
          ])
        }
      } as never,
      whatsAppAccountId: 'profile-1',
      runtimeBindingId: 'runtime-1',
      config: {} as never,
      runtimeConfig: {} as never,
      groups: {} as never,
      transport: {
        getGroupCapabilities,
        getGroupMetadataSnapshot: vi.fn()
      } as never,
      chatArchive: {} as never
    });

    await expect(ops.resolveCommunitySuggestionTarget({ unitId: 'scope-1' }))
      .rejects.toThrow(/exactly one directly attached enabled community; found 2/i);
    expect(getGroupCapabilities).not.toHaveBeenCalled();
  });

  it('requires the bot to be a live administrator of the exact parent', async () => {
    const findMany = vi.fn(async () => [{ chatId: 'community@g.us' }]);
    const ops = createPluginCommunityOperations({
      db: {
        unit: { findFirst: vi.fn(async () => ({ id: 'scope-1' })) },
        botProfile: { findFirst: vi.fn(async () => ({ id: 'scope-1' })) },
        groupRegistry: { findMany }
      } as never,
      whatsAppAccountId: 'profile-1',
      runtimeBindingId: 'runtime-1',
      config: {} as never,
      runtimeConfig: {} as never,
      groups: {} as never,
      transport: {
        getGroupCapabilities: vi.fn(async () => ({
          ...capabilities(),
          botIsAdmin: false
        })),
        getGroupMetadataSnapshot: vi.fn(async () => ({
          chatId: 'community@g.us',
          isCommunity: true,
          metadataKeys: ['isCommunity'],
          source: 'test'
        }))
      } as never,
      chatArchive: {} as never
    });

    await expect(ops.resolveCommunitySuggestionTarget({ unitId: 'scope-1' }))
      .rejects.toThrow(/bot is not an administrator/i);
    expect(findMany).toHaveBeenCalledOnce();
  });

  it('resolves an already-started rejection debt against its exact runtime-owned parent', async () => {
    const findFirst = vi.fn(async () => ({ chatId: 'previous-community@g.us' }));
    const findMany = vi.fn(async () => [{ chatId: 'joined-child@g.us' }]);
    const ops = createPluginCommunityOperations({
      db: {
        unit: { findFirst: vi.fn(async () => ({ id: 'scope-1' })) },
        botProfile: { findFirst: vi.fn(async () => ({ id: 'scope-1' })) },
        groupRegistry: { findFirst, findMany }
      } as never,
      whatsAppAccountId: 'profile-1',
      runtimeBindingId: 'runtime-1',
      config: {} as never,
      runtimeConfig: {} as never,
      groups: {} as never,
      transport: {
        getGroupCapabilities: vi.fn(async () => capabilities()),
        getGroupMetadataSnapshot: vi.fn(async (chatId: string) => {
          if (chatId === 'previous-community@g.us') {
            return {
              chatId,
              isCommunity: true,
              metadataKeys: ['isCommunity'],
              source: 'test'
            };
          }
          return {
            chatId,
            linkedParent: 'previous-community@g.us',
            isCommunity: false,
            metadataKeys: ['linkedParent', 'isCommunity'],
            source: 'test'
          };
        })
      } as never,
      chatArchive: {} as never
    });

    await expect(ops.resolveCommunitySuggestionTarget({
      unitId: 'scope-1',
      communityJid: 'previous-community@g.us'
    })).resolves.toEqual({
      communityJid: 'previous-community@g.us',
      joinedSubgroupHintJid: 'joined-child@g.us'
    });
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'runtime-1',
        chatId: 'previous-community@g.us'
      },
      select: { chatId: true }
    });
  });

  it('rejects an exact debt parent that is not owned by this runtime', async () => {
    const getGroupCapabilities = vi.fn();
    const ops = createPluginCommunityOperations({
      db: {
        unit: { findFirst: vi.fn(async () => ({ id: 'scope-1' })) },
        botProfile: { findFirst: vi.fn(async () => ({ id: 'scope-1' })) },
        groupRegistry: { findFirst: vi.fn(async () => null) }
      } as never,
      whatsAppAccountId: 'profile-1',
      runtimeBindingId: 'runtime-1',
      config: {} as never,
      runtimeConfig: {} as never,
      groups: {} as never,
      transport: {
        getGroupCapabilities,
        getGroupMetadataSnapshot: vi.fn()
      } as never,
      chatArchive: {} as never
    });

    await expect(ops.resolveCommunitySuggestionTarget({
      unitId: 'scope-1',
      communityJid: 'foreign-community@g.us'
    })).rejects.toThrow(/does not belong to this WhatsApp runtime/i);
    expect(getGroupCapabilities).not.toHaveBeenCalled();
  });

  it('does not manufacture a target without a live exact child hint', async () => {
    const findMany = vi.fn()
      .mockResolvedValueOnce([{ chatId: 'community@g.us' }])
      .mockResolvedValueOnce([{ chatId: 'stale-child@g.us' }]);
    const ops = createPluginCommunityOperations({
      db: {
        unit: { findFirst: vi.fn(async () => ({ id: 'scope-1' })) },
        botProfile: { findFirst: vi.fn(async () => ({ id: 'scope-1' })) },
        groupRegistry: { findMany }
      } as never,
      whatsAppAccountId: 'profile-1',
      runtimeBindingId: 'runtime-1',
      config: {} as never,
      runtimeConfig: {} as never,
      groups: {} as never,
      transport: {
        getGroupCapabilities: vi.fn(async () => capabilities()),
        getGroupMetadataSnapshot: vi.fn(async (chatId: string) => {
          if (chatId === 'community@g.us') {
            return {
              chatId,
              isCommunity: true,
              metadataKeys: ['isCommunity'],
              source: 'test'
            };
          }
          return {
            chatId,
            linkedParent: 'other-community@g.us',
            metadataKeys: ['linkedParent'],
            source: 'test'
          };
        })
      } as never,
      chatArchive: {} as never
    });

    await expect(ops.resolveCommunitySuggestionTarget({ unitId: 'scope-1' }))
      .rejects.toThrow(/no verified live joined subgroup query hint/i);
  });

  it('creates managed community subgroups with enforced parent and child defaults', async () => {
    const calls: string[] = [];
    const transport = {
      reconcileGroupSettings: groupSettingsReconciler(calls),
      getGroupCapabilities: vi.fn(async () => capabilities()),
      setCommunityGroupCreateEveryoneAllowed: vi.fn(async (chatId: string, enabled: boolean) => {
        calls.push(`parent-group-create:${chatId}:${String(enabled)}`);
      }),
      setCommunityMemberAddEveryoneAllowed: vi.fn(async (chatId: string, enabled: boolean) => {
        calls.push(`parent-member-add:${chatId}:${String(enabled)}`);
      }),
      setGroupAddMembersAdminsOnly: vi.fn(async (chatId: string, enabled: boolean) => {
        calls.push(`member-add:${chatId}:${String(enabled)}`);
      }),
      createCommunitySubgroupCandidate: vi.fn(async () => {
        calls.push('create');
        return verifiedCommunitySubgroup({ chatId: 'child@g.us', title: 'Launch Crew', participants: {} });
      }),
      addParticipant: vi.fn(async () => undefined),
      getGroupParticipants: vi.fn(async () => participants('creator@c.us', 'friend@c.us')),
      linkCommunityGroup: vi.fn(async () => {
        calls.push('link');
      }),
      setGroupDescription: vi.fn(async (chatId: string, description: string) => {
        calls.push(`description:${chatId}:${description}`);
      }),
      setGroupDisappearingMessages: vi.fn(async (chatId: string, duration: number) => {
        calls.push(`disappearing:${chatId}:${String(duration)}`);
      }),
      setGroupInfoAdminsOnly: vi.fn(async (chatId: string, enabled: boolean) => {
        calls.push(`info:${chatId}:${String(enabled)}`);
      }),
      setGroupMessagesAdminsOnly: vi.fn(async (chatId: string, enabled: boolean) => {
        calls.push(`messages:${chatId}:${String(enabled)}`);
      }),
      setGroupMembershipApprovalMode: vi.fn(async (chatId: string, enabled: boolean) => {
        calls.push(`approval:${chatId}:${String(enabled)}`);
      })
    };
    const groups = {
      registerLinkedCommunityChild: vi.fn(async () => {
        calls.push('register');
      }),
      syncGroupCommunityMetadata: vi.fn(async () => {
        calls.push('metadata');
      }),
      registerCandidate: vi.fn(async () => {
        calls.push('attach');
      }),
      syncCurrentGroupMembers: vi.fn(async () => {
        calls.push('participants');
        return 3;
      })
    };
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: groups as never,
      transport: transport as never,
      chatArchive: {} as never
    });

    await expect(provisionManagedCommunitySubgroupForTest(ops, {
      unitId: 'scope-1',
      title: ' Launch Crew ',
      description: ' Coordination ',
      participantWids: ['creator@c.us', 'friend@c.us', 'creator@c.us'],
      parentCommunityWid: 'community@g.us',
      creationPolicy: defaultCommunitySubgroupCreationPolicy
    })).resolves.toMatchObject({
      created: { chatId: 'child@g.us', title: 'Launch Crew' },
      participantCount: 3
    });

    expect(transport.createCommunitySubgroupCandidate).toHaveBeenCalledWith(
      'Launch Crew',
      'community@g.us',
      CREATOR_EVIDENCE
    );
    expect(transport.linkCommunityGroup).toHaveBeenCalledWith(
      'child@g.us',
      'community@g.us',
      [CREATOR_EVIDENCE],
      [],
      { mutationPolicy: 'verify_only' }
    );
    expect(groups.registerLinkedCommunityChild).toHaveBeenCalledWith({
      childChatId: 'child@g.us',
      parentCommunityChatId: 'community@g.us',
      displayName: 'Launch Crew',
      unitId: 'scope-1',
      metadataSource: 'plugin.communitySubgroup.complete',
      transport
    });
    expect(groups.syncGroupCommunityMetadata).not.toHaveBeenCalled();
    expect(groups.registerCandidate).toHaveBeenCalledWith('scope-1', 'child@g.us', 'Launch Crew');
    expect(transport.reconcileGroupSettings).toHaveBeenCalledWith('child@g.us', {
      description: 'Coordination',
      disappearingMessagesSeconds: 0,
      infoAdminsOnly: true,
      messagesAdminsOnly: false,
      addMembersAdminsOnly: false,
      membershipApproval: false
    });
    expect(calls).toEqual([
      'create',
      'attach',
      'settings:child@g.us',
      'attach',
      'link',
      'register',
      'participants',
      'parent-group-create:community@g.us:false',
      'parent-member-add:community@g.us:true'
    ]);
  });

  it('applies custom managed community subgroup creation policy', async () => {
    const calls: string[] = [];
    const transport = {
      reconcileGroupSettings: groupSettingsReconciler(calls),
      getGroupCapabilities: vi.fn(async () => capabilities()),
      setCommunityGroupCreateEveryoneAllowed: vi.fn(async (chatId: string, enabled: boolean) => {
        calls.push(`parent-group-create:${chatId}:${String(enabled)}`);
      }),
      setCommunityMemberAddEveryoneAllowed: vi.fn(async (chatId: string, enabled: boolean) => {
        calls.push(`parent-member-add:${chatId}:${String(enabled)}`);
      }),
      setGroupAddMembersAdminsOnly: vi.fn(async (chatId: string, enabled: boolean) => {
        calls.push(`member-add:${chatId}:${String(enabled)}`);
      }),
      createCommunitySubgroupCandidate: vi.fn(async () => {
        calls.push('create');
        return verifiedCommunitySubgroup({ chatId: 'child@g.us', title: 'Launch Crew', participants: {} });
      }),
      addParticipant: vi.fn(async () => undefined),
      getGroupParticipants: vi.fn(async () => participants('creator@c.us', 'friend@c.us')),
      linkCommunityGroup: vi.fn(async () => {
        calls.push('link');
      }),
      setGroupDescription: vi.fn(async () => undefined),
      setGroupDisappearingMessages: vi.fn(async (chatId: string, duration: number) => {
        calls.push(`disappearing:${chatId}:${String(duration)}`);
      }),
      setGroupInfoAdminsOnly: vi.fn(async (chatId: string, enabled: boolean) => {
        calls.push(`info:${chatId}:${String(enabled)}`);
      }),
      setGroupMessagesAdminsOnly: vi.fn(async (chatId: string, enabled: boolean) => {
        calls.push(`messages:${chatId}:${String(enabled)}`);
      }),
      setGroupMembershipApprovalMode: vi.fn(async (chatId: string, enabled: boolean) => {
        calls.push(`approval:${chatId}:${String(enabled)}`);
      })
    };
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: {
        registerLinkedCommunityChild: vi.fn(async () => {
          calls.push('register');
        }),
        syncGroupCommunityMetadata: vi.fn(async () => undefined),
        registerCandidate: vi.fn(async () => undefined),
        syncCurrentGroupMembers: vi.fn(async () => undefined)
      } as never,
      transport: transport as never,
      chatArchive: {} as never
    });

    await provisionManagedCommunitySubgroupForTest(ops, {
      unitId: 'scope-1',
      title: 'Launch Crew',
      participantWids: ['creator@c.us', 'friend@c.us'],
      parentCommunityWid: 'community@g.us',
      creationPolicy: {
        infoEditPermission: 'all_members',
        sendMessagesPermission: 'admins_only',
        memberAddPermission: 'admins_only',
        joinApproval: true,
        disappearingMessages: '7d',
        parentGroupCreatePermission: 'everyone',
        parentMemberAddPermission: 'community_admins'
      }
    });

    expect(transport.createCommunitySubgroupCandidate).toHaveBeenCalledWith(
      'Launch Crew',
      'community@g.us',
      CREATOR_EVIDENCE
    );
    expect(transport.linkCommunityGroup).toHaveBeenCalledWith(
      'child@g.us',
      'community@g.us',
      [CREATOR_EVIDENCE],
      [],
      { mutationPolicy: 'verify_only' }
    );
    expect(transport.reconcileGroupSettings).toHaveBeenCalledWith('child@g.us', {
      disappearingMessagesSeconds: 604800,
      infoAdminsOnly: false,
      messagesAdminsOnly: true,
      addMembersAdminsOnly: true,
      membershipApproval: true
    });
    expect(calls).toEqual([
      'create',
      'settings:child@g.us',
      'link',
      'register',
      'parent-group-create:community@g.us:true',
      'parent-member-add:community@g.us:false'
    ]);
  });

  it('continues subgroup creation when parent community policy sync is rejected', async () => {
    const calls: string[] = [];
    const transport = {
      reconcileGroupSettings: groupSettingsReconciler(calls),
      getGroupCapabilities: vi.fn(async () => capabilities()),
      setCommunityGroupCreateEveryoneAllowed: vi.fn(async () => {
        calls.push('parent-group-create-failed');
        throw new Error('bad request');
      }),
      setCommunityMemberAddEveryoneAllowed: vi.fn(async () => {
        calls.push('parent-member-add-failed');
        throw new Error('bad request');
      }),
      setGroupAddMembersAdminsOnly: vi.fn(async (chatId: string, enabled: boolean) => {
        calls.push(`member-add:${chatId}:${String(enabled)}`);
      }),
      createCommunitySubgroupCandidate: vi.fn(async () => {
        calls.push('create');
        return verifiedCommunitySubgroup({ chatId: 'child@g.us', title: 'Launch Crew', participants: {} });
      }),
      addParticipant: vi.fn(async () => undefined),
      getGroupParticipants: vi.fn(async () => participants('creator@lid', 'friend@lid')),
      linkCommunityGroup: vi.fn(async () => {
        calls.push('link');
      }),
      setGroupDescription: vi.fn(async () => undefined),
      setGroupDisappearingMessages: vi.fn(async () => undefined),
      setGroupInfoAdminsOnly: vi.fn(async () => undefined),
      setGroupMessagesAdminsOnly: vi.fn(async () => undefined),
      setGroupMembershipApprovalMode: vi.fn(async () => undefined)
    };
    const groups = {
      registerCandidate: vi.fn(async () => {
        calls.push('attach');
      }),
      registerLinkedCommunityChild: vi.fn(async () => {
        calls.push('register');
      }),
      syncCurrentGroupMembers: vi.fn(async () => 2)
    };
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: groups as never,
      transport: transport as never,
      chatArchive: {} as never
    });

    await expect(provisionManagedCommunitySubgroupForTest(ops, {
      unitId: 'scope-1',
      title: 'Launch Crew',
      participantWids: ['creator@lid', 'friend@lid'],
      parentCommunityWid: 'community@g.us',
      creationPolicy: defaultCommunitySubgroupCreationPolicy
    })).resolves.toMatchObject({
      created: { chatId: 'child@g.us', title: 'Launch Crew' },
      participantCount: 2
    });

    expect(transport.createCommunitySubgroupCandidate).toHaveBeenCalledWith(
      'Launch Crew',
      'community@g.us',
      CREATOR_EVIDENCE
    );
    expect(transport.linkCommunityGroup).toHaveBeenCalledWith(
      'child@g.us',
      'community@g.us',
      [CREATOR_EVIDENCE],
      [],
      { mutationPolicy: 'verify_only' }
    );
    expect(calls).toEqual([
      'create',
      'attach',
      'settings:child@g.us',
      'attach',
      'link',
      'register',
      'parent-group-create-failed',
      'parent-member-add-failed'
    ]);
  });

  it('reports parent policy reconciliation exceptions as child-bearing provisioning failures', async () => {
    const { ops } = managedSubgroupPolicyHarness(
      vi.fn(async () => undefined),
      vi.fn(async () => undefined)
    );
    const policy = { ...defaultCommunitySubgroupCreationPolicy };
    Object.defineProperty(policy, 'parentGroupCreatePermission', {
      enumerable: true,
      get() {
        throw new Error('parent policy state unavailable');
      }
    });

    let failure: unknown;
    try {
      await provisionManagedCommunitySubgroupForTest(ops, {
        unitId: 'scope-1',
        title: 'Launch Crew',
        participantWids: ['creator@c.us'],
        parentCommunityWid: 'community@g.us',
        creationPolicy: policy
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ManagedCommunitySubgroupProvisioningError);
    expect(failure).toMatchObject({
      stage: 'reconcile_parent_policy',
      provisioning: {
        unitId: 'scope-1',
        parentCommunityWid: 'community@g.us',
        created: { chatId: 'child-1@g.us', title: 'Child 1' },
        standaloneRegistered: true,
        attendeesReconciled: true,
        communityLinkConfirmed: true,
        linkedChildRegistered: true
      }
    });
    expect((failure as Error).message).toContain('reconciling parent community policy');
    expect((failure as Error).message).toContain('parent policy state unavailable');
  });

  it('reports an invalid candidate parent as a child-bearing provisioning failure', async () => {
    const invalidCreated = {
      chatId: 'invalid-child@g.us',
      title: 'Launch Crew',
      participants: {},
      intendedParentCommunityJid: 'other-community@g.us',
      requiredCreator: REQUIRED_CREATOR
    };
    const transport = {
      reconcileGroupSettings: groupSettingsReconciler(),
      getGroupCapabilities: vi.fn(async () => capabilities()),
      createCommunitySubgroupCandidate: vi.fn(async () => invalidCreated)
    };
    const groups = {
      registerCandidate: vi.fn(),
      registerLinkedCommunityChild: vi.fn()
    };
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: groups as never,
      transport: transport as never,
      chatArchive: {} as never
    });

    let failure: unknown;
    try {
      await provisionManagedCommunitySubgroupForTest(ops, {
        unitId: 'scope-1',
        title: 'Launch Crew',
        participantWids: ['creator@c.us'],
        parentCommunityWid: 'community@g.us',
        creationPolicy: defaultCommunitySubgroupCreationPolicy
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ManagedCommunitySubgroupProvisioningError);
    expect(failure).toMatchObject({
      stage: 'create_candidate',
      provisioning: {
        unitId: 'scope-1',
        parentCommunityWid: 'community@g.us',
        created: invalidCreated,
        standaloneRegistered: false,
        attendeesReconciled: false,
        communityLinkConfirmed: false,
        linkedChildRegistered: false
      }
    });
    expect((failure as ManagedCommunitySubgroupProvisioningError).created).toEqual(invalidCreated);
    expect(groups.registerCandidate).not.toHaveBeenCalled();
    expect(groups.registerLinkedCommunityChild).not.toHaveBeenCalled();
  });

  it('tracks partially applied parent policy across A to B to A transitions', async () => {
    const setGroupCreate = vi.fn(async () => undefined);
    const setMemberAdd = vi.fn(async (_chatId: string, enabled: boolean) => {
      if (!enabled) {
        throw new Error('member-add policy rejected');
      }
    });
    const { ops } = managedSubgroupPolicyHarness(setGroupCreate, setMemberAdd);
    const policyA = defaultCommunitySubgroupCreationPolicy;
    const policyB = {
      ...defaultCommunitySubgroupCreationPolicy,
      parentGroupCreatePermission: 'everyone' as const,
      parentMemberAddPermission: 'community_admins' as const
    };

    await provisionPolicyTestSubgroup(ops, 'A-1', policyA);
    await provisionPolicyTestSubgroup(ops, 'B', policyB);
    await provisionPolicyTestSubgroup(ops, 'A-2', policyA);

    expect(setGroupCreate.mock.calls).toEqual([
      ['community@g.us', false],
      ['community@g.us', true],
      ['community@g.us', false]
    ]);
    expect(setMemberAdd.mock.calls).toEqual([
      ['community@g.us', true],
      ['community@g.us', false]
    ]);
  });

  it('serializes concurrent parent policy transitions for the same community', async () => {
    const policyCalls: string[] = [];
    let markFirstStarted: (() => void) | undefined;
    let releaseFirst: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    const firstRelease = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const setGroupCreate = vi.fn(async (_chatId: string, enabled: boolean) => {
      policyCalls.push(`group:${String(enabled)}:start`);
      if (!enabled && setGroupCreate.mock.calls.length === 1) {
        markFirstStarted?.();
        await firstRelease;
      }
      policyCalls.push(`group:${String(enabled)}:end`);
    });
    const setMemberAdd = vi.fn(async (_chatId: string, enabled: boolean) => {
      policyCalls.push(`member:${String(enabled)}`);
    });
    const { ops, groups } = managedSubgroupPolicyHarness(setGroupCreate, setMemberAdd);
    const policyB = {
      ...defaultCommunitySubgroupCreationPolicy,
      parentGroupCreatePermission: 'everyone' as const,
      parentMemberAddPermission: 'community_admins' as const
    };

    const first = provisionPolicyTestSubgroup(
      ops,
      'first',
      defaultCommunitySubgroupCreationPolicy
    );
    await firstStarted;
    const second = provisionPolicyTestSubgroup(ops, 'second', policyB);
    await vi.waitFor(() => {
      expect(groups.syncCurrentGroupMembers).toHaveBeenCalledTimes(2);
    });
    expect(policyCalls).toEqual(['group:false:start']);

    releaseFirst?.();
    await Promise.all([first, second]);

    expect(policyCalls).toEqual([
      'group:false:start',
      'group:false:end',
      'member:true',
      'group:true:start',
      'group:true:end',
      'member:false'
    ]);
  });

  it('does not gate candidate creation on generic parent capability readback', async () => {
    const calls: string[] = [];
    const transport = {
      reconcileGroupSettings: groupSettingsReconciler(calls),
      getGroupCapabilities: vi.fn(async () => {
        calls.push('capability-failed');
        throw new Error('info query returned status 429: rate-overlimit');
      }),
      setCommunityGroupCreateEveryoneAllowed: vi.fn(async () => {
        calls.push('parent-group-create-failed');
        throw new Error('info query returned status 429: rate-overlimit');
      }),
      setCommunityMemberAddEveryoneAllowed: vi.fn(async () => {
        calls.push('parent-member-add-failed');
        throw new Error('info query returned status 429: rate-overlimit');
      }),
      setGroupAddMembersAdminsOnly: vi.fn(async (chatId: string, enabled: boolean) => {
        calls.push(`member-add:${chatId}:${String(enabled)}`);
      }),
      createCommunitySubgroupCandidate: vi.fn(async () => {
        calls.push('create');
        return verifiedCommunitySubgroup({ chatId: 'child@g.us', title: 'Launch Crew', participants: {} });
      }),
      addParticipant: vi.fn(async () => undefined),
      getGroupParticipants: vi.fn(async () => participants('creator@lid', 'friend@lid')),
      linkCommunityGroup: vi.fn(async () => {
        calls.push('link');
      }),
      setGroupDescription: vi.fn(async () => undefined),
      setGroupDisappearingMessages: vi.fn(async () => undefined),
      setGroupInfoAdminsOnly: vi.fn(async () => undefined),
      setGroupMessagesAdminsOnly: vi.fn(async () => undefined),
      setGroupMembershipApprovalMode: vi.fn(async () => undefined)
    };
    const groups = {
      getGroupStatus: vi.fn(async () => ({ latestCapability: { botIsAdmin: true } })),
      registerCandidate: vi.fn(async () => {
        calls.push('attach');
      }),
      registerLinkedCommunityChild: vi.fn(async () => {
        calls.push('register');
      }),
      syncCurrentGroupMembers: vi.fn(async () => 2)
    };
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: groups as never,
      transport: transport as never,
      chatArchive: {} as never
    });

    await expect(provisionManagedCommunitySubgroupForTest(ops, {
      unitId: 'scope-1',
      title: 'Launch Crew',
      participantWids: ['creator@lid', 'friend@lid'],
      parentCommunityWid: 'community@g.us',
      creationPolicy: defaultCommunitySubgroupCreationPolicy
    })).resolves.toMatchObject({
      created: { chatId: 'child@g.us', title: 'Launch Crew' },
      participantCount: 2
    });

    expect(groups.getGroupStatus).not.toHaveBeenCalled();
    expect(transport.getGroupCapabilities).not.toHaveBeenCalled();
    expect(transport.createCommunitySubgroupCandidate).toHaveBeenCalledWith(
      'Launch Crew',
      'community@g.us',
      CREATOR_EVIDENCE
    );
    expect(transport.linkCommunityGroup).toHaveBeenCalledWith(
      'child@g.us',
      'community@g.us',
      [CREATOR_EVIDENCE],
      [],
      { mutationPolicy: 'verify_only' }
    );
    expect(calls).toEqual([
      'create',
      'attach',
      'settings:child@g.us',
      'attach',
      'link',
      'register',
      'parent-group-create-failed',
      'parent-member-add-failed'
    ]);
  });

  it('creates an atomic linked-parent candidate before link readback and attendee reconciliation', async () => {
    const calls: string[] = [];
    const transport = {
      reconcileGroupSettings: groupSettingsReconciler(calls),
      getGroupCapabilities: vi.fn(async () => capabilities()),
      setCommunityGroupCreateEveryoneAllowed: vi.fn(async (chatId: string, enabled: boolean) => {
        calls.push(`parent-group-create:${chatId}:${String(enabled)}`);
      }),
      setCommunityMemberAddEveryoneAllowed: vi.fn(async (chatId: string, enabled: boolean) => {
        calls.push(`parent-member-add:${chatId}:${String(enabled)}`);
      }),
      setGroupAddMembersAdminsOnly: vi.fn(async (chatId: string, enabled: boolean) => {
        calls.push(`member-add:${chatId}:${String(enabled)}`);
      }),
      createCommunitySubgroupCandidate: vi.fn(async () => {
        calls.push('create-subgroup');
        return verifiedCommunitySubgroup({ chatId: 'child@g.us', title: 'Launch Crew', participants: {} });
      }),
      addParticipant: vi.fn(async () => undefined),
      getGroupParticipants: vi.fn(async () => participants('creator@lid')),
      linkCommunityGroup: vi.fn(async () => {
        calls.push('link');
      }),
      setGroupDescription: vi.fn(async () => undefined),
      setGroupDisappearingMessages: vi.fn(async (chatId: string, duration: number) => {
        calls.push(`disappearing:${chatId}:${String(duration)}`);
      }),
      setGroupInfoAdminsOnly: vi.fn(async (chatId: string, enabled: boolean) => {
        calls.push(`info:${chatId}:${String(enabled)}`);
      }),
      setGroupMessagesAdminsOnly: vi.fn(async (chatId: string, enabled: boolean) => {
        calls.push(`messages:${chatId}:${String(enabled)}`);
      }),
      setGroupMembershipApprovalMode: vi.fn(async (chatId: string, enabled: boolean) => {
        calls.push(`approval:${chatId}:${String(enabled)}`);
      })
    };
    const groups = {
      registerCandidate: vi.fn(async () => {
        calls.push('attach');
      }),
      registerLinkedCommunityChild: vi.fn(async () => {
        calls.push('register');
      }),
      syncCurrentGroupMembers: vi.fn(async () => {
        calls.push('participants');
        return 1;
      })
    };
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: groups as never,
      transport: transport as never,
      chatArchive: {} as never
    });

    await expect(provisionManagedCommunitySubgroupForTest(ops, {
      unitId: 'scope-1',
      title: 'Launch Crew',
      participantWids: ['creator@lid', 'creator@lid'],
      parentCommunityWid: 'community@g.us',
      creationPolicy: defaultCommunitySubgroupCreationPolicy
    })).resolves.toMatchObject({
      created: { chatId: 'child@g.us', title: 'Launch Crew' },
      participantCount: 1
    });

    expect(transport.createCommunitySubgroupCandidate).toHaveBeenCalledWith(
      'Launch Crew',
      'community@g.us',
      CREATOR_EVIDENCE
    );
    expect(transport.linkCommunityGroup).toHaveBeenCalledWith(
      'child@g.us',
      'community@g.us',
      [CREATOR_EVIDENCE],
      [],
      { mutationPolicy: 'verify_only' }
    );
    expect(groups.registerLinkedCommunityChild).toHaveBeenCalledWith({
      childChatId: 'child@g.us',
      parentCommunityChatId: 'community@g.us',
      displayName: 'Launch Crew',
      unitId: 'scope-1',
      metadataSource: 'plugin.communitySubgroup.complete',
      transport
    });
    expect(calls).toEqual([
      'create-subgroup',
      'attach',
      'settings:child@g.us',
      'attach',
      'link',
      'register',
      'participants',
      'parent-group-create:community@g.us:false',
      'parent-member-add:community@g.us:true'
    ]);
  });

  it('keeps attendees out of atomic candidate creation and reconciles them after parent verification', async () => {
    const calls: string[] = [];
    const transport = {
      reconcileGroupSettings: groupSettingsReconciler(),
      getGroupCapabilities: vi.fn(async () => capabilities()),
      setCommunityGroupCreateEveryoneAllowed: vi.fn(async () => undefined),
      setCommunityMemberAddEveryoneAllowed: vi.fn(async () => undefined),
      setGroupAddMembersAdminsOnly: vi.fn(async () => undefined),
      createCommunitySubgroupCandidate: vi.fn(async () => {
        calls.push('create-subgroup');
        return verifiedCommunitySubgroup({ chatId: 'child@g.us', title: 'Launch Crew', participants: {} });
      }),
      addParticipant: vi.fn(async () => undefined),
      getGroupParticipants: vi.fn(async () => participants('creator@lid', 'friend@lid')),
      linkCommunityGroup: vi.fn(async () => {
        calls.push('link');
      }),
      setGroupDescription: vi.fn(async () => undefined),
      setGroupDisappearingMessages: vi.fn(async () => undefined),
      setGroupInfoAdminsOnly: vi.fn(async () => undefined),
      setGroupMessagesAdminsOnly: vi.fn(async () => undefined),
      setGroupMembershipApprovalMode: vi.fn(async () => undefined)
    };
    const groups = {
      registerCandidate: vi.fn(async () => {
        calls.push('attach');
      }),
      registerLinkedCommunityChild: vi.fn(async () => undefined),
      syncCurrentGroupMembers: vi.fn(async () => undefined)
    };
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: groups as never,
      transport: transport as never,
      chatArchive: {} as never
    });

    await expect(provisionManagedCommunitySubgroupForTest(ops, {
      unitId: 'scope-1',
      title: 'Launch Crew',
      participantWids: ['creator@lid', 'friend@lid'],
      parentCommunityWid: 'community@g.us',
      creationPolicy: defaultCommunitySubgroupCreationPolicy
    })).resolves.toMatchObject({
      created: { chatId: 'child@g.us', title: 'Launch Crew' }
    });

    expect(transport.createCommunitySubgroupCandidate).toHaveBeenCalledWith(
      'Launch Crew',
      'community@g.us',
      CREATOR_EVIDENCE
    );
    expect(transport.linkCommunityGroup).toHaveBeenCalledWith(
      'child@g.us',
      'community@g.us',
      [CREATOR_EVIDENCE],
      [],
      { mutationPolicy: 'verify_only' }
    );
    expect(groups.registerLinkedCommunityChild).toHaveBeenCalledWith({
      childChatId: 'child@g.us',
      parentCommunityChatId: 'community@g.us',
      displayName: 'Launch Crew',
      unitId: 'scope-1',
      metadataSource: 'plugin.communitySubgroup.complete',
      transport
    });
    expect(calls).toEqual(['create-subgroup', 'attach', 'attach', 'link']);
  });

  it('uses service-selected authoritative addresses when creating attendee groups', async () => {
    const customCreatorEvidence = buildGroupParticipantIdentityEvidence({
      identityId: 'identity:creator',
      canonicalWid: '351100000001@c.us',
      targets: {
        phoneNumberJid: '351100000001@s.whatsapp.net',
        storageJid: '351100000001@s.whatsapp.net'
      },
      correlationWids: ['351100000001@s.whatsapp.net']
    });
    const transport = {
      reconcileGroupSettings: groupSettingsReconciler(),
      getGroupCapabilities: vi.fn(async () => capabilities()),
      setCommunityGroupCreateEveryoneAllowed: vi.fn(async () => undefined),
      setCommunityMemberAddEveryoneAllowed: vi.fn(async () => undefined),
      setGroupAddMembersAdminsOnly: vi.fn(async () => undefined),
      createCommunitySubgroupCandidate: vi.fn(async () => verifiedCommunitySubgroup(
        { chatId: 'child@g.us', title: 'Launch Crew', participants: {} },
        'community@g.us',
        {
          identityId: customCreatorEvidence.identityId,
          participantWid: customCreatorEvidence.targets.phoneNumberJid,
          evidenceDigest: customCreatorEvidence.evidenceDigest
        }
      )),
      addParticipant: vi.fn(async () => undefined),
      getGroupParticipants: vi.fn(async () => participants('351100000001@c.us', '351100000002@c.us')),
      linkCommunityGroup: vi.fn(async () => undefined),
      setGroupDescription: vi.fn(async () => undefined),
      setGroupDisappearingMessages: vi.fn(async () => undefined),
      setGroupInfoAdminsOnly: vi.fn(async () => undefined),
      setGroupMessagesAdminsOnly: vi.fn(async () => undefined),
      setGroupMembershipApprovalMode: vi.fn(async () => undefined)
    };
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: {
        registerCandidate: vi.fn(async () => undefined),
        registerLinkedCommunityChild: vi.fn(async () => undefined),
        syncCurrentGroupMembers: vi.fn(async () => undefined)
      } as never,
      transport: transport as never,
      chatArchive: {} as never,
      identityAddresses: new IdentityAddressTestDouble([
        {
          wid: 'creator@c.us',
          aliases: ['creator@c.us', 'creator@lid', '351100000001@c.us'],
          deliveryChatId: '351100000001@c.us',
          identityId: 'identity:creator'
        },
        {
          wid: 'friend@lid',
          aliases: ['friend@lid', '351100000002@c.us'],
          deliveryChatId: '351100000002@c.us'
        }
      ])
    });

    await expect(provisionManagedCommunitySubgroupForTest(ops, {
      unitId: 'scope-1',
      title: 'Launch Crew',
      participantWids: ['creator@lid', '351100000001@c.us', 'friend@lid', 'friend@lid'],
      parentCommunityWid: 'community@g.us',
      creationPolicy: defaultCommunitySubgroupCreationPolicy
    })).resolves.toMatchObject({
      created: { chatId: 'child@g.us', title: 'Launch Crew' }
    });

    expect(transport.createCommunitySubgroupCandidate).toHaveBeenCalledWith(
      'Launch Crew',
      'community@g.us',
      customCreatorEvidence
    );
    expect(transport.linkCommunityGroup).toHaveBeenCalledWith(
      'child@g.us',
      'community@g.us',
      [customCreatorEvidence],
      [],
      { mutationPolicy: 'verify_only' }
    );
  });

  it('adds missing attendees when WhatsApp creates the subgroup without them', async () => {
    const calls: string[] = [];
    let currentParticipants = participants('bot@c.us', 'creator@c.us');
    const transport = {
      reconcileGroupSettings: groupSettingsReconciler(),
      getGroupCapabilities: vi.fn(async () => capabilities()),
      setCommunityGroupCreateEveryoneAllowed: vi.fn(async () => undefined),
      setCommunityMemberAddEveryoneAllowed: vi.fn(async () => undefined),
      setGroupAddMembersAdminsOnly: vi.fn(async () => undefined),
      createCommunitySubgroupCandidate: vi.fn(async () => {
        calls.push('create');
        return verifiedCommunitySubgroup({
          chatId: 'child@g.us',
          title: 'Launch Crew',
          participants: {
            'bot@c.us': {
              isGroupCreator: true,
              isInviteV4Sent: false
            }
          }
        });
      }),
      addParticipant: vi.fn(async (_chatId: string, participantWid: string) => {
        calls.push(`add:${participantWid}`);
        currentParticipants = participants('bot@c.us', 'creator@c.us', participantWid);
      }),
      getGroupParticipants: vi.fn(async () => currentParticipants),
      linkCommunityGroup: vi.fn(async () => {
        calls.push('link');
      }),
      setGroupDescription: vi.fn(async () => undefined),
      setGroupDisappearingMessages: vi.fn(async () => undefined),
      setGroupInfoAdminsOnly: vi.fn(async () => undefined),
      setGroupMessagesAdminsOnly: vi.fn(async () => undefined),
      setGroupMembershipApprovalMode: vi.fn(async () => undefined)
    };
    const groups = {
      registerCandidate: vi.fn(async () => undefined),
      registerLinkedCommunityChild: vi.fn(async () => undefined),
      syncCurrentGroupMembers: vi.fn(async () => 2)
    };
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: groups as never,
      transport: transport as never,
      chatArchive: {} as never
    });

    await expect(provisionManagedCommunitySubgroupForTest(ops, {
      unitId: 'scope-1',
      title: 'Launch Crew',
      participantWids: ['creator@lid', 'friend@lid'],
      parentCommunityWid: 'community@g.us',
      creationPolicy: defaultCommunitySubgroupCreationPolicy
    })).resolves.toMatchObject({
      created: {
        chatId: 'child@g.us',
        participants: {
          'bot@c.us': expect.any(Object),
          [REQUIRED_CREATOR.participantWid]: expect.objectContaining({
            requiredCreatorMembershipStatus: 'membership_confirmed'
          }),
          'friend@lid': expect.any(Object)
        }
      },
      participantCount: 2
    });

    expect(transport.addParticipant).toHaveBeenCalledWith('child@g.us', 'friend@lid');
    expect(transport.linkCommunityGroup).toHaveBeenCalledWith(
      'child@g.us',
      'community@g.us',
      [CREATOR_EVIDENCE],
      [],
      { mutationPolicy: 'verify_only' }
    );
    expect(calls).toEqual(['create', 'link', 'add:friend@lid']);
  });

  it('clears one exact candidate invite, sends one private creator invite, and then remains read-only', async () => {
    const clearCommunityPendingInviteV4Participants = vi.fn(async (
      childGroupJid: string,
      participantEvidence: typeof CREATOR_EVIDENCE[]
    ) => ({
      childGroupJid,
      participants: participantEvidence.map((evidence) => ({
        identityId: evidence.identityId,
        requestedWid: evidence.targets.phoneNumberJid,
        observed: { jid: evidence.targets.phoneNumberJid },
        status: 'already_absent' as const
      }))
    }));
    const addParticipant = vi.fn(async (_chatId: string, participantWid: string) => ({
      participantWid,
      status: 'invited' as const,
      statusCode: 403,
      message: 'private invitation sent',
      isInviteV4Sent: true
    }));
    const linkCommunityGroup = vi.fn();
    const ops = creatorReconciliationOperations({
      clearCommunityPendingInviteV4Participants,
      addParticipant,
      getGroupParticipants: vi.fn(async () => participants('bot@c.us')),
      linkCommunityGroup
    });

    const first = await completeCreatorMembershipForTest(ops, {
      'creator@c.us': {
        message: 'creator missing after groupCreate',
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'initial_create_missing'
      }
    }).catch((error: unknown) => error);

    expect(first).toBeInstanceOf(ManagedCommunitySubgroupProvisioningError);
    expect(first).toMatchObject({
      stage: 'reconcile_creator',
      recoveryDisposition: 'creator_membership_verify_only',
      mutationDisposition: 'not_attempted',
      preconditionReason: 'invite_pending'
    });
    expect((first as ManagedCommunitySubgroupProvisioningError).created.participants[
      REQUIRED_CREATOR.participantWid
    ]).toMatchObject({
      statusCode: 403,
      isInviteV4Sent: true,
      requiredCreatorMembershipStatus: 'invite_pending'
    });
    expect(clearCommunityPendingInviteV4Participants).toHaveBeenCalledOnce();
    expect(clearCommunityPendingInviteV4Participants).toHaveBeenCalledWith(
      'child@g.us',
      [CREATOR_EVIDENCE]
    );
    expect(addParticipant).toHaveBeenCalledOnce();
    expect(addParticipant).toHaveBeenCalledWith(
      'child@g.us',
      CREATOR_EVIDENCE.targets.storageJid
    );
    expect(linkCommunityGroup).not.toHaveBeenCalled();

    const second = await completeCreatorMembershipForTest(
      ops,
      (first as ManagedCommunitySubgroupProvisioningError).created.participants
    ).catch((error: unknown) => error);

    expect(second).toMatchObject({
      stage: 'reconcile_creator',
      preconditionReason: 'invite_pending'
    });
    expect(clearCommunityPendingInviteV4Participants).toHaveBeenCalledOnce();
    expect(addParticipant).toHaveBeenCalledOnce();
    expect(linkCommunityGroup).not.toHaveBeenCalled();
  });

  it('hydrates a persisted Web PN creator reference and rekeys its exact durable outcome before reconciliation', async () => {
    const claimRequiredGroupCreatorAdd = vi.fn(async () => ({ status: 'absent' as const }));
    const clearCommunityPendingInviteV4Participants = vi.fn();
    const addRequiredGroupCreatorOnce = vi.fn();
    const linkCommunityGroup = vi.fn();
    const ops = creatorReconciliationOperations({
      claimRequiredGroupCreatorAdd,
      clearCommunityPendingInviteV4Participants,
      addRequiredGroupCreatorOnce,
      getGroupParticipants: vi.fn(async () => participants('bot@c.us')),
      linkCommunityGroup
    });

    const failure = await ops.reconcileManagedCommunitySubgroupCreator({
      unitId: 'scope-1',
      chatId: 'child@g.us',
      title: 'Launch Crew',
      requiredCreator: {
        identityId: REQUIRED_CREATOR.identityId,
        participantWid: '351900000001@c.us'
      },
      participants: {
        '351900000001@c.us': {
          message: 'Provider execution outcome is unknown.',
          isGroupCreator: false,
          isInviteV4Sent: false,
          requiredCreatorMembershipStatus: 'outcome_ambiguous'
        },
        'unrelated@lid': {
          message: 'Stale duplicate creator marker.',
          isGroupCreator: false,
          isInviteV4Sent: false,
          requiredCreatorMembershipStatus: 'technical_retry_pending'
        }
      },
      parentCommunityWid: 'community@g.us'
    }).catch((error: unknown) => error);

    expect(failure).toMatchObject({
      stage: 'reconcile_creator',
      preconditionReason: 'creator_action_required',
      created: {
        requiredCreator: REQUIRED_CREATOR,
        participants: {
          [REQUIRED_CREATOR.participantWid]: {
            message: 'Provider execution outcome is unknown.',
            requiredCreatorMembershipStatus: 'outcome_ambiguous'
          },
          'unrelated@lid': {
            message: 'Stale duplicate creator marker.'
          }
        }
      }
    });
    expect((failure as ManagedCommunitySubgroupProvisioningError).created.participants)
      .not.toHaveProperty('351900000001@c.us');
    expect((failure as ManagedCommunitySubgroupProvisioningError).created.participants['unrelated@lid'])
      .not.toHaveProperty('requiredCreatorMembershipStatus');
    expect(claimRequiredGroupCreatorAdd).toHaveBeenCalledWith(
      'child@g.us',
      CREATOR_EVIDENCE,
      expect.stringMatching(/^community-subgroup-required-creator:v1:/),
      'rearm_existing_only'
    );
    expect(clearCommunityPendingInviteV4Participants).not.toHaveBeenCalled();
    expect(addRequiredGroupCreatorOnce).not.toHaveBeenCalled();
    expect(linkCommunityGroup).not.toHaveBeenCalled();
  });

  it('rearms an exact persisted Web PN creator outcome through the frozen LID receipt and confirms membership', async () => {
    const idempotencyKey = requiredCreatorAddIdempotencyKey(
      'child@g.us',
      REQUIRED_CREATOR.identityId
    );
    const claimRequiredGroupCreatorAdd = vi.fn(async () => ({
      status: 'claimed_pre_execute' as const,
      creatorIdentityId: REQUIRED_CREATOR.identityId,
      providerWid: CREATOR_EVIDENCE.targets.storageJid,
      claimToken: 'rearmed-creator-claim'
    }));
    const clearCommunityPendingInviteV4Participants = vi.fn(async () => ({
      childGroupJid: 'child@g.us',
      participants: [{
        identityId: REQUIRED_CREATOR.identityId,
        requestedWid: CREATOR_EVIDENCE.targets.phoneNumberJid,
        observed: {
          jid: CREATOR_EVIDENCE.targets.storageJid,
          phoneNumber: CREATOR_EVIDENCE.targets.phoneNumberJid
        },
        status: 'already_absent' as const
      }]
    }));
    const addRequiredGroupCreatorOnce = vi.fn(async () => ({
      creatorIdentityId: REQUIRED_CREATOR.identityId,
      providerWid: CREATOR_EVIDENCE.targets.storageJid,
      providerObservation: {
        jid: CREATOR_EVIDENCE.targets.storageJid,
        phoneNumber: CREATOR_EVIDENCE.targets.phoneNumberJid
      },
      status: 'added' as const,
      statusCode: 200,
      message: 'creator added',
      isInviteV4Sent: false,
      replayed: false
    }));
    let participantReads = 0;
    const ops = creatorReconciliationOperations({
      claimRequiredGroupCreatorAdd,
      clearCommunityPendingInviteV4Participants,
      addRequiredGroupCreatorOnce,
      getGroupParticipants: vi.fn(async () => {
        participantReads += 1;
        return participantReads === 1
          ? participants('bot@c.us')
          : participants('bot@c.us', 'creator@lid');
      }),
      linkCommunityGroup: vi.fn()
    });

    const result = await ops.reconcileManagedCommunitySubgroupCreator({
      unitId: 'scope-1',
      chatId: 'child@g.us',
      title: 'Launch Crew',
      requiredCreator: {
        identityId: REQUIRED_CREATOR.identityId,
        participantWid: '351900000001@c.us'
      },
      participants: {
        '351900000001@c.us': {
          message: 'Legacy parser could not classify the frozen receipt.',
          isGroupCreator: false,
          isInviteV4Sent: false,
          requiredCreatorMembershipStatus: 'outcome_ambiguous'
        },
        'unrelated@lid': {
          message: 'Stale duplicate creator marker.',
          isGroupCreator: false,
          isInviteV4Sent: false,
          requiredCreatorMembershipStatus: 'technical_retry_pending'
        }
      },
      parentCommunityWid: 'community@g.us'
    });

    expect(result.created).toMatchObject({
      requiredCreator: REQUIRED_CREATOR,
      participants: {
        [REQUIRED_CREATOR.participantWid]: {
          statusCode: 200,
          message: 'Initiating creator membership confirmed by fresh group metadata.',
          requiredCreatorMembershipStatus: 'membership_confirmed'
        },
        'unrelated@lid': {
          message: 'Stale duplicate creator marker.'
        }
      }
    });
    expect(result.created.participants).not.toHaveProperty('351900000001@c.us');
    expect(result.created.participants['unrelated@lid'])
      .not.toHaveProperty('requiredCreatorMembershipStatus');
    expect(claimRequiredGroupCreatorAdd).toHaveBeenCalledWith(
      'child@g.us',
      CREATOR_EVIDENCE,
      idempotencyKey,
      'rearm_existing_only'
    );
    expect(clearCommunityPendingInviteV4Participants).toHaveBeenCalledOnce();
    expect(clearCommunityPendingInviteV4Participants).toHaveBeenCalledWith(
      'child@g.us',
      [CREATOR_EVIDENCE]
    );
    expect(addRequiredGroupCreatorOnce).toHaveBeenCalledWith(
      'child@g.us',
      REQUIRED_CREATOR.identityId,
      CREATOR_EVIDENCE.targets.storageJid,
      idempotencyKey,
      'rearmed-creator-claim'
    );
  });

  it('replays a completed creator invite receipt without revoking it after an application crash', async () => {
    const clearCommunityPendingInviteV4Participants = vi.fn(async (
      childGroupJid: string,
      participantEvidence: typeof CREATOR_EVIDENCE[]
    ) => ({
      childGroupJid,
      participants: participantEvidence.map((evidence) => ({
        identityId: evidence.identityId,
        requestedWid: evidence.targets.phoneNumberJid,
        observed: { jid: evidence.targets.phoneNumberJid },
        status: 'already_absent' as const
      }))
    }));
    const addResult = {
      creatorIdentityId: REQUIRED_CREATOR.identityId,
      providerWid: CREATOR_EVIDENCE.targets.storageJid,
      providerObservation: { jid: CREATOR_EVIDENCE.targets.storageJid },
      status: 'invited' as const,
      statusCode: 403,
      message: 'private invitation sent',
      actionReason: 'privacy_restriction' as const,
      inviteDeliveryStatus: 'sent' as const,
      isInviteV4Sent: true,
      replayed: false
    };
    let completed = false;
    const claimRequiredGroupCreatorAdd = vi.fn(async () => completed
      ? {
          status: 'completed' as const,
          creatorIdentityId: REQUIRED_CREATOR.identityId,
          providerWid: CREATOR_EVIDENCE.targets.storageJid,
          result: { ...addResult, replayed: true }
        }
      : {
          status: 'claimed_pre_execute' as const,
          creatorIdentityId: REQUIRED_CREATOR.identityId,
          providerWid: CREATOR_EVIDENCE.targets.storageJid,
          claimToken: 'one-use-token'
        });
    const addRequiredGroupCreatorOnce = vi.fn(async () => {
      completed = true;
      return addResult;
    });
    const linkCommunityGroup = vi.fn();
    const ops = creatorReconciliationOperations({
      claimRequiredGroupCreatorAdd,
      addRequiredGroupCreatorOnce,
      clearCommunityPendingInviteV4Participants,
      getGroupParticipants: vi.fn(async () => participants('bot@c.us')),
      linkCommunityGroup
    });
    const candidateParticipants = {
      'creator@c.us': {
        message: 'creator missing after groupCreate',
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'initial_create_missing' as const
      }
    };

    const beforeCrash = await completeCreatorMembershipForTest(
      ops,
      candidateParticipants
    ).catch((error: unknown) => error);
    expect(beforeCrash).toMatchObject({
      stage: 'reconcile_creator',
      preconditionReason: 'invite_pending'
    });

    // Simulate a process crash before the returned participant outcome can be
    // checkpointed: recovery starts from the original candidate state.
    const afterRestart = await completeCreatorMembershipForTest(
      ops,
      candidateParticipants
    ).catch((error: unknown) => error);
    expect(afterRestart).toMatchObject({
      stage: 'reconcile_creator',
      preconditionReason: 'invite_pending',
      created: {
        participants: {
          [REQUIRED_CREATOR.participantWid]: {
            isInviteV4Sent: true,
            requiredCreatorMembershipStatus: 'invite_pending'
          }
        }
      }
    });
    expect(claimRequiredGroupCreatorAdd).toHaveBeenCalledTimes(2);
    expect(clearCommunityPendingInviteV4Participants).toHaveBeenCalledOnce();
    expect(addRequiredGroupCreatorOnce).toHaveBeenCalledOnce();
    expect(linkCommunityGroup).not.toHaveBeenCalled();
  });

  it('turns a stale acknowledged direct creator add into read-only manual join state', async () => {
    const claimRequiredGroupCreatorAdd = vi.fn(async () => ({ status: 'absent' as const }));
    const clearCommunityPendingInviteV4Participants = vi.fn();
    const addParticipant = vi.fn();
    const linkCommunityGroup = vi.fn();
    const ops = creatorReconciliationOperations({
      claimRequiredGroupCreatorAdd,
      clearCommunityPendingInviteV4Participants,
      addParticipant,
      getGroupParticipants: vi.fn(async () => participants('bot@c.us')),
      linkCommunityGroup
    });

    const failure = await completeCreatorMembershipForTest(ops, {
      [REQUIRED_CREATOR.participantWid]: {
        statusCode: 200,
        message: 'direct add acknowledged',
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'direct_add_pending'
      }
    }).catch((error: unknown) => error);

    expect(failure).toMatchObject({
      stage: 'reconcile_creator',
      recoveryDisposition: 'creator_membership_verify_only',
      mutationDisposition: 'not_attempted',
      preconditionReason: 'creator_action_required',
      created: {
        participants: {
          [REQUIRED_CREATOR.participantWid]: {
            isInviteV4Sent: false,
            requiredCreatorMembershipStatus: 'direct_add_not_observed'
          }
        }
      }
    });
    expect(clearCommunityPendingInviteV4Participants).not.toHaveBeenCalled();
    expect(addParticipant).not.toHaveBeenCalled();
    expect(linkCommunityGroup).not.toHaveBeenCalled();
  });

  it('tells a blocked required creator how to join, once per outcome, and still reports the blocked step', async () => {
    const sendText = vi.fn(async () => ({ messageId: 'notice-1' }));
    const translatorForIdentity = vi.fn(async () => (key: string, params?: Record<string, unknown>) =>
      `${key}|${String(params?.title)}|${String(params?.link)}`);
    const ops = creatorReconciliationOperations({
      claimRequiredGroupCreatorAdd: vi.fn(async () => ({ status: 'absent' as const })),
      clearCommunityPendingInviteV4Participants: vi.fn(),
      addParticipant: vi.fn(),
      getGroupParticipants: vi.fn(async () => participants('bot@c.us')),
      getGroupInviteCode: vi.fn(async () => 'JoinCode1'),
      linkCommunityGroup: vi.fn(),
      sendText
    }, { translatorForIdentity });
    const state = {
      [REQUIRED_CREATOR.participantWid]: {
        statusCode: 200,
        message: 'direct add acknowledged',
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'direct_add_pending' as const
      }
    };

    const first = await completeCreatorMembershipForTest(ops, state).catch((error: unknown) => error);
    expect(first).toBeInstanceOf(ManagedCommunitySubgroupProvisioningError);
    expect(first).toMatchObject({ stage: 'reconcile_creator', preconditionReason: 'creator_action_required' });
    expect(translatorForIdentity).toHaveBeenCalledWith(REQUIRED_CREATOR.identityId, 'scope-1');
    expect(sendText).toHaveBeenCalledOnce();
    const [chatId, text, options] = sendText.mock.calls[0] as unknown as [string, string, { idempotencyKey: string }];
    expect(chatId).toBe('10000000000029@lid');
    expect(text).toBe('core.subgroup.creatorNotice.notSeen|Launch Crew|https://chat.whatsapp.com/JoinCode1');
    expect(options.idempotencyKey).toMatch(/^core:subgroup-creator-notice:v1:[0-9a-f]{64}$/u);

    // A retry of the same blocked step asks the transport again with the same key, which keeps it to one message.
    await completeCreatorMembershipForTest(ops, state).catch(() => undefined);
    expect(sendText).toHaveBeenCalledTimes(2);
    expect((sendText.mock.calls[1] as unknown as [string, string, { idempotencyKey: string }])[2].idempotencyKey)
      .toBe(options.idempotencyKey);
  });

  it('keeps the blocked creator error when the notice cannot be sent', async () => {
    const ops = creatorReconciliationOperations({
      claimRequiredGroupCreatorAdd: vi.fn(async () => ({ status: 'absent' as const })),
      clearCommunityPendingInviteV4Participants: vi.fn(),
      addParticipant: vi.fn(),
      getGroupParticipants: vi.fn(async () => participants('bot@c.us')),
      getGroupInviteCode: vi.fn(async () => 'JoinCode1'),
      linkCommunityGroup: vi.fn(),
      sendText: vi.fn(async () => { throw new Error('transport offline'); })
    }, { translatorForIdentity: vi.fn(async () => (key: string) => key) });

    const failure = await completeCreatorMembershipForTest(ops, {
      [REQUIRED_CREATOR.participantWid]: {
        statusCode: 200,
        message: 'direct add acknowledged',
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'direct_add_pending'
      }
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ManagedCommunitySubgroupProvisioningError);
    expect(failure).toMatchObject({ stage: 'reconcile_creator', preconditionReason: 'creator_action_required' });
  });

  it('turns stale confirmed creator membership into read-only manual rejoin state', async () => {
    const claimRequiredGroupCreatorAdd = vi.fn(async () => ({ status: 'absent' as const }));
    const clearCommunityPendingInviteV4Participants = vi.fn();
    const addParticipant = vi.fn();
    const linkCommunityGroup = vi.fn();
    const ops = creatorReconciliationOperations({
      claimRequiredGroupCreatorAdd,
      clearCommunityPendingInviteV4Participants,
      addParticipant,
      getGroupParticipants: vi.fn(async () => participants('bot@c.us')),
      linkCommunityGroup
    });

    const failure = await completeCreatorMembershipForTest(ops, {
      [REQUIRED_CREATOR.participantWid]: {
        statusCode: 200,
        message: 'creator membership was previously confirmed',
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'membership_confirmed'
      }
    }).catch((error: unknown) => error);

    expect(failure).toMatchObject({
      stage: 'reconcile_creator',
      recoveryDisposition: 'creator_membership_verify_only',
      mutationDisposition: 'not_attempted',
      preconditionReason: 'creator_action_required',
      created: {
        participants: {
          [REQUIRED_CREATOR.participantWid]: {
            isInviteV4Sent: false,
            requiredCreatorMembershipStatus: 'direct_add_not_observed'
          }
        }
      }
    });
    expect(clearCommunityPendingInviteV4Participants).not.toHaveBeenCalled();
    expect(addParticipant).not.toHaveBeenCalled();
    expect(linkCommunityGroup).not.toHaveBeenCalled();
  });

  it('keeps an exact creator invite-cleanup failure in technical read-only recovery', async () => {
    const clearCommunityPendingInviteV4Participants = vi.fn(async () => {
      throw new Error('pending invite cleanup unavailable');
    });
    const addParticipant = vi.fn();
    const linkCommunityGroup = vi.fn();
    const ops = creatorReconciliationOperations({
      clearCommunityPendingInviteV4Participants,
      addParticipant,
      getGroupParticipants: vi.fn(async () => participants('bot@c.us')),
      linkCommunityGroup
    });

    const first = await completeCreatorMembershipForTest(ops, {
      'creator@c.us': {
        message: 'creator missing after groupCreate',
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'initial_create_missing'
      }
    }).catch((error: unknown) => error);

    expect(first).toMatchObject({
      stage: 'reconcile_creator',
      preconditionReason: 'creator_membership_pending',
      created: {
        participants: {
          [REQUIRED_CREATOR.participantWid]: {
            isInviteV4Sent: false,
            requiredCreatorMembershipStatus: 'technical_retry_pending'
          }
        }
      }
    });
    expect(clearCommunityPendingInviteV4Participants).toHaveBeenCalledOnce();
    expect(addParticipant).not.toHaveBeenCalled();
    expect(linkCommunityGroup).not.toHaveBeenCalled();

    await completeCreatorMembershipForTest(
      ops,
      (first as ManagedCommunitySubgroupProvisioningError).created.participants
    ).catch(() => undefined);
    expect(clearCommunityPendingInviteV4Participants).toHaveBeenCalledTimes(2);
    expect(addParticipant).not.toHaveBeenCalled();
    expect(linkCommunityGroup).not.toHaveBeenCalled();
  });

  it('continues normal creation when WhatsApp truthfully reports a pending invitation', async () => {
    const calls: string[] = [];
    const invitation = {
      statusCode: 403,
      message: 'private invitation sent',
      isGroupCreator: false,
      isInviteV4Sent: true
    };
    const transport = {
      reconcileGroupSettings: groupSettingsReconciler(calls),
      getGroupCapabilities: vi.fn(async () => capabilities()),
      setCommunityGroupCreateEveryoneAllowed: vi.fn(async () => undefined),
      setCommunityMemberAddEveryoneAllowed: vi.fn(async () => undefined),
      setGroupAddMembersAdminsOnly: vi.fn(async () => {
        calls.push('member-add');
      }),
      createCommunitySubgroupCandidate: vi.fn(async () => {
        calls.push('create');
        return verifiedCommunitySubgroup({
          chatId: 'child@g.us',
          title: 'Launch Crew',
          participants: {
            '351100000001@c.us': invitation
          }
        });
      }),
      addParticipant: vi.fn(async (_chatId: string, participantWid: string) => {
        calls.push(`invite:${participantWid}`);
        return {
          participantWid,
          status: 'invited' as const,
          ...invitation
        };
      }),
      getGroupParticipants: vi.fn(async () => participants('bot@lid', 'creator@c.us')),
      linkCommunityGroup: vi.fn(async () => {
        calls.push('link');
      }),
      setGroupDescription: vi.fn(async () => undefined),
      setGroupDisappearingMessages: vi.fn(async () => undefined),
      setGroupInfoAdminsOnly: vi.fn(async () => undefined),
      setGroupMessagesAdminsOnly: vi.fn(async () => undefined),
      setGroupMembershipApprovalMode: vi.fn(async () => {
        calls.push('approval');
      })
    };
    const groups = {
      registerCandidate: vi.fn(async () => {
        calls.push('attach');
      }),
      registerLinkedCommunityChild: vi.fn(async () => {
        calls.push('register');
      }),
      syncCurrentGroupMembers: vi.fn(async () => 1)
    };
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: groups as never,
      transport: transport as never,
      chatArchive: {} as never,
      identityAddresses: new IdentityAddressTestDouble([
        {
          wid: '351900000001@c.us',
          aliases: ['351900000001@c.us', '10000000000029@lid', 'creator@c.us', 'creator@lid'],
          deliveryChatId: '10000000000029@lid',
          identityId: 'identity:creator'
        },
        {
          wid: 'pending@lid',
          aliases: ['pending@lid', '351100000001@c.us'],
          deliveryChatId: '351100000001@c.us'
        }
      ])
    });

    await expect(provisionManagedCommunitySubgroupForTest(ops, {
      unitId: 'scope-1',
      title: 'Launch Crew',
      participantWids: ['pending@lid'],
      parentCommunityWid: 'community@g.us',
      creationPolicy: defaultCommunitySubgroupCreationPolicy
    })).resolves.toMatchObject({
      created: {
        chatId: 'child@g.us',
        participants: {
          'pending@lid': invitation,
          '351100000001@c.us': {
            ...invitation
          }
        }
      },
      participantCount: 1
    });

    expect(transport.createCommunitySubgroupCandidate).toHaveBeenCalledWith(
      'Launch Crew',
      'community@g.us',
      CREATOR_EVIDENCE
    );
    expect(transport.addParticipant).not.toHaveBeenCalled();
    expect(transport.linkCommunityGroup).toHaveBeenCalledWith(
      'child@g.us',
      'community@g.us',
      [CREATOR_EVIDENCE],
      [],
      { mutationPolicy: 'verify_only' }
    );
    expect(groups.registerLinkedCommunityChild).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([
      'create',
      'attach',
      'settings:child@g.us',
      'attach',
      'link',
      'register'
    ]);
  });

  it('preserves typed pre-create certainty without inventing a child checkpoint', async () => {
    const transportError = new TransportCommunitySubgroupPreCreateError(
      'baileys',
      'community@g.us',
      'not_created',
      {
        phase: 'group_create',
        title: 'Sesimbra',
        participantCount: 1,
        statusCode: 400,
        serverError: 'bad-request'
      },
      new Error('bad-request')
    );
    const transport = {
      getGroupCapabilities: vi.fn(async () => capabilities()),
      createCommunitySubgroupCandidate: vi.fn(async () => {
        throw transportError;
      })
    };
    const groups = {
      registerCandidate: vi.fn(),
      registerLinkedCommunityChild: vi.fn()
    };
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {} as never,
      groups: groups as never,
      transport: transport as never,
      chatArchive: {} as never
    });

    const failure = await provisionManagedCommunitySubgroupForTest(ops, {
      unitId: 'scope-1',
      title: 'Sesimbra',
      participantWids: ['351100000001@c.us'],
      parentCommunityWid: 'community@g.us',
      creationPolicy: defaultCommunitySubgroupCreationPolicy
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ManagedCommunitySubgroupPreCreateError);
    expect(failure).toMatchObject({
      code: 'managed_community_subgroup_pre_create_failed',
      stage: 'create_standalone',
      provisioning: {
        unitId: 'scope-1',
        parentCommunityWid: 'community@g.us',
        title: 'Sesimbra',
        creatorIdentityId: 'identity:creator',
        providerId: 'baileys',
        certainty: 'not_created',
        details: {
          phase: 'group_create',
          statusCode: 400
        }
      }
    });
    expect((failure as ManagedCommunitySubgroupPreCreateError).retryableWithoutCheckpoint).toBe(true);
    expect((failure as Error).cause).toBe(transportError);
    expect(groups.registerCandidate).not.toHaveBeenCalled();
    expect(groups.registerLinkedCommunityChild).not.toHaveBeenCalled();
  });

  it('classifies authoritative creator evidence lookup failure as safely not created', async () => {
    const createCommunitySubgroupCandidate = vi.fn();
    const groups = {
      registerCandidate: vi.fn(),
      registerLinkedCommunityChild: vi.fn()
    };
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {} as never,
      groups: groups as never,
      transport: { createCommunitySubgroupCandidate } as never,
      chatArchive: {} as never,
      identityAddresses: {
        resolveGroupParticipantEvidenceByIdentityId: vi.fn(async () => {
          throw new Error('identity evidence source temporarily unavailable');
        })
      }
    });

    const failure = await ops.createManagedCommunitySubgroupCandidate({
      unitId: 'scope-1',
      title: 'Launch Crew',
      creatorIdentityId: REQUIRED_CREATOR.identityId,
      parentCommunityWid: 'community@g.us'
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ManagedCommunitySubgroupPreCreateError);
    expect(failure).toMatchObject({
      retryableWithoutCheckpoint: true,
      provisioning: {
        unitId: 'scope-1',
        parentCommunityWid: 'community@g.us',
        title: 'Launch Crew',
        creatorIdentityId: REQUIRED_CREATOR.identityId,
        providerId: 'platform.identity-address-service',
        certainty: 'not_created',
        details: {
          phase: 'validate_request',
          participantCount: 1,
          serverError: 'identity evidence source temporarily unavailable'
        }
      }
    });
    expect(createCommunitySubgroupCandidate).not.toHaveBeenCalled();
    expect(groups.registerCandidate).not.toHaveBeenCalled();
  });

  it('keeps an exact existing child retryable when authoritative creator evidence hydration is unavailable', async () => {
    const claimRequiredGroupCreatorAdd = vi.fn();
    const clearCommunityPendingInviteV4Participants = vi.fn();
    const linkCommunityGroup = vi.fn();
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {} as never,
      groups: {} as never,
      transport: {
        claimRequiredGroupCreatorAdd,
        clearCommunityPendingInviteV4Participants,
        linkCommunityGroup
      } as never,
      chatArchive: {} as never,
      identityAddresses: {
        resolveGroupParticipantEvidenceByIdentityId: vi.fn(async () => {
          throw new Error('identity evidence source temporarily unavailable');
        })
      }
    });

    const failure = await ops.reconcileManagedCommunitySubgroupCreator({
      unitId: 'scope-1',
      chatId: 'child@g.us',
      title: 'Launch Crew',
      requiredCreator: {
        identityId: REQUIRED_CREATOR.identityId,
        participantWid: '351900000001@c.us'
      },
      participants: {
        '351900000001@c.us': {
          message: 'Exact candidate is durably checkpointed.',
          isGroupCreator: false,
          isInviteV4Sent: false,
          requiredCreatorMembershipStatus: 'technical_retry_pending'
        }
      },
      parentCommunityWid: 'community@g.us'
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TransportCommunityLinkPreconditionError);
    expect(failure).toMatchObject({
      childGroupJid: 'child@g.us',
      parentCommunityJid: 'community@g.us',
      reason: 'creator_membership_unreadable',
      mutationDisposition: 'not_attempted',
      recoveryDisposition: 'creator_membership_verify_only'
    });
    expect(claimRequiredGroupCreatorAdd).not.toHaveBeenCalled();
    expect(clearCommunityPendingInviteV4Participants).not.toHaveBeenCalled();
    expect(linkCommunityGroup).not.toHaveBeenCalled();
  });

  it('keeps a post-create failure visible and exposes typed provisioning context for resumption', async () => {
    const calls: string[] = [];
    const created = {
      chatId: 'child@g.us',
      title: 'Launch Crew',
      intendedParentCommunityJid: 'community@g.us',
      requiredCreator: REQUIRED_CREATOR,
      participants: {
        [REQUIRED_CREATOR.participantWid]: {
          statusCode: 200,
          message: 'added',
          isGroupCreator: false,
          isInviteV4Sent: false
        }
      }
    };
    const linkError = new TransportCommunityLinkError(
      'link',
      'baileys',
      created.chatId,
      'community@g.us',
      'acknowledged',
      [],
      new Error('provider link timed out'),
      'verify_only'
    );
    const transport = {
      getGroupCapabilities: vi.fn(async () => capabilities()),
      setCommunityGroupCreateEveryoneAllowed: vi.fn(async () => undefined),
      setCommunityMemberAddEveryoneAllowed: vi.fn(async () => undefined),
      setGroupAddMembersAdminsOnly: vi.fn(async () => undefined),
      createCommunitySubgroupCandidate: vi.fn(async () => {
        calls.push('create');
        throw new TransportCommunitySubgroupCandidateCreationError(
          'baileys',
          'community@g.us',
          created,
          linkError
        );
      }),
      addParticipant: vi.fn(),
      getGroupParticipants: vi.fn(async () => participants('creator@lid')),
      linkCommunityGroup: vi.fn(async () => {
        calls.push('link');
        throw new Error('provider link timed out');
      }),
      setGroupDescription: vi.fn(),
      setGroupDisappearingMessages: vi.fn(),
      setGroupInfoAdminsOnly: vi.fn(),
      setGroupMessagesAdminsOnly: vi.fn(),
      setGroupMembershipApprovalMode: vi.fn()
    };
    const groups = {
      registerCandidate: vi.fn(async () => {
        calls.push('attach');
      }),
      registerLinkedCommunityChild: vi.fn(),
      syncCurrentGroupMembers: vi.fn()
    };
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: groups as never,
      transport: transport as never,
      chatArchive: {} as never
    });

    let failure: unknown;
    try {
      await provisionManagedCommunitySubgroupForTest(ops, {
        unitId: 'scope-1',
        title: 'Launch Crew',
        participantWids: ['creator@lid'],
        parentCommunityWid: 'community@g.us',
        creationPolicy: defaultCommunitySubgroupCreationPolicy
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ManagedCommunitySubgroupProvisioningError);
    expect(failure).toMatchObject({
      code: 'managed_community_subgroup_provisioning_failed',
      stage: 'create_candidate',
      recoveryDisposition: 'verify_only',
      mutationDisposition: 'acknowledged',
      provisioning: {
        unitId: 'scope-1',
        parentCommunityWid: 'community@g.us',
        created,
        standaloneRegistered: true,
        attendeesReconciled: false,
        communityLinkConfirmed: false,
        linkedChildRegistered: false
      }
    });
    expect((failure as ManagedCommunitySubgroupProvisioningError).created).toEqual(created);
    expect((failure as Error).message).toContain(
      'Managed community subgroup failed while creating the atomically linked subgroup candidate'
    );
    expect((failure as Error).message).toContain('provider link timed out');
    expect(groups.registerCandidate).toHaveBeenCalledWith('scope-1', 'child@g.us', 'Launch Crew');
    expect(groups.registerLinkedCommunityChild).not.toHaveBeenCalled();
    expect(transport.createCommunitySubgroupCandidate).toHaveBeenCalledTimes(1);
    expect(transport.linkCommunityGroup).not.toHaveBeenCalled();
    expect(calls).toEqual(['create', 'attach']);
  });

  it('resumes through readback-only link verification and recreates revoked invitations afterward', async () => {
    const calls: string[] = [];
    const transport = {
      createCommunitySubgroupCandidate: vi.fn(),
      getGroupParticipants: vi.fn(async () => {
        calls.push('participants');
        return participants('creator@c.us', '351100000001@c.us');
      }),
      addParticipant: vi.fn(async (_chatId: string, participantWid: string) => {
        calls.push(`invite:${participantWid}`);
        return {
          participantWid,
          status: 'invited' as const,
          statusCode: 403,
          message: 'private invitation sent',
          isInviteV4Sent: true
        };
      }),
      getGroupMetadataSnapshot: vi.fn(async () => {
        calls.push('metadata');
        return {
          chatId: 'child@g.us',
          linkedParent: 'community@g.us',
          metadataKeys: ['linkedParent'],
          source: 'whatsmeow.GetGroupInfo'
        };
      }),
      getCommunityLinkedGroups: vi.fn(async () => {
        calls.push('linked-groups');
        return [];
      }),
      linkCommunityGroup: vi.fn(async () => {
        calls.push('link');
      }),
      setGroupDescription: vi.fn(async () => {
        calls.push('description');
      }),
      setGroupDisappearingMessages: vi.fn(async () => {
        calls.push('disappearing');
      }),
      setGroupInfoAdminsOnly: vi.fn(async () => {
        calls.push('info');
      }),
      setGroupMessagesAdminsOnly: vi.fn(async () => {
        calls.push('messages');
      }),
      setGroupAddMembersAdminsOnly: vi.fn(async () => {
        calls.push('member-add');
      }),
      setGroupMembershipApprovalMode: vi.fn(async () => {
        calls.push('approval');
      })
    };
    const groups = {
      registerCandidate: vi.fn(async () => {
        calls.push('attach');
      }),
      registerLinkedCommunityChild: vi.fn(async () => {
        calls.push('register');
      }),
      syncCurrentGroupMembers: vi.fn(async () => {
        calls.push('sync');
        return 1;
      })
    };
    const exactPendingInviteEvidenceWid = '100000000000024@lid';
    const persistedInvite = {
      statusCode: 403,
      message: 'private invitation sent',
      isGroupCreator: false,
      isInviteV4Sent: true
    };
    const identityAddresses = new IdentityAddressTestDouble([
      {
        wid: 'present@lid',
        aliases: ['present@lid', '351100000001@c.us'],
        deliveryChatId: '351100000001@c.us'
      },
      {
        wid: 'pending@lid',
        aliases: ['pending@lid', '351100000002@c.us'],
        deliveryChatId: '351100000002@c.us'
      },
      {
        wid: 'creator@c.us',
        aliases: ['creator@c.us'],
        deliveryChatId: 'creator@c.us',
        identityId: 'identity:creator'
      }
    ]);
    const stageJournal = vi.fn(async (_entry: { data: { action: string; metadataJson: unknown } }) => ({}));
    const ops = createPluginCommunityOperations({
      db: { auditLog: { create: stageJournal } } as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: groups as never,
      transport: transport as never,
      chatArchive: {} as never,
      identityAddresses: {
        resolveStableIdentity: vi.fn(async (wid: string) => {
          if (wid === exactPendingInviteEvidenceWid) {
            throw new Error('stale invite identity');
          }
          return identityAddresses.resolveStableIdentity(wid);
        })
      }
    });

    await expect(ops.completeManagedCommunitySubgroup({
      unitId: 'scope-1',
      chatId: 'child@g.us',
      title: 'Launch Crew',
      requiredCreator: REQUIRED_CREATOR,
      description: 'Coordination',
      participantWids: ['present@lid', 'pending@lid'],
      participants: {
        [exactPendingInviteEvidenceWid]: persistedInvite
      },
      parentCommunityWid: 'community@g.us',
      creationPolicy: defaultCommunitySubgroupCreationPolicy
    })).resolves.toMatchObject({
      created: {
        chatId: 'child@g.us',
        title: 'Launch Crew',
        participants: {
          'present@lid': {
            statusCode: 200,
            isInviteV4Sent: false
          },
          'pending@lid': persistedInvite,
          [exactPendingInviteEvidenceWid]: persistedInvite
        }
      },
      participantCount: 1
    });

    const journalEntries = stageJournal.mock.calls.map(([call]) => call.data);
    expect(journalEntries).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'community_subgroup.complete.started', metadataJson: expect.objectContaining({ stage: 'link_parent_verify' }) }),
      expect.objectContaining({ action: 'community_subgroup.complete.completed', metadataJson: expect.objectContaining({ stage: 'reconcile_parent_policy' }) })
    ]));

    expect(transport.createCommunitySubgroupCandidate).not.toHaveBeenCalled();
    expect(transport.addParticipant).toHaveBeenCalledWith('child@g.us', '351100000002@c.us');
    expect(transport.linkCommunityGroup).toHaveBeenCalledWith(
      'child@g.us',
      'community@g.us',
      [CREATOR_EVIDENCE],
      [],
      { mutationPolicy: 'verify_only' }
    );
    expect(groups.registerCandidate).toHaveBeenCalledWith('scope-1', 'child@g.us', 'Launch Crew');
    expect(groups.registerLinkedCommunityChild).toHaveBeenCalledWith(expect.objectContaining({
      childChatId: 'child@g.us',
      parentCommunityChatId: 'community@g.us',
      unitId: 'scope-1',
      metadataSource: 'plugin.communitySubgroup.complete'
    }));
    expect(calls).toEqual([
      'attach',
      'participants',
      'link',
      'participants',
      'invite:351100000002@c.us',
      'register',
      'sync'
    ]);
  });

  it('delegates resume idempotency to the first-class Baileys link operation', async () => {
    const calls: string[] = [];
    const transport = {
      createCommunitySubgroupCandidate: vi.fn(),
      getContactAliases: vi.fn(async (wid: string) => [wid]),
      getGroupParticipants: vi.fn(async () => {
        calls.push('participants');
        return participants('bot@lid', 'creator@lid');
      }),
      addParticipant: vi.fn(async (_chatId: string, participantWid: string) => {
        calls.push(`invite:${participantWid}`);
        return {
          participantWid,
          status: 'invited' as const,
          statusCode: 403,
          message: 'private invitation sent',
          isInviteV4Sent: true
        };
      }),
      getGroupMetadataSnapshot: vi.fn(async () => {
        calls.push('metadata');
        return {
          chatId: 'child@g.us',
          metadataKeys: [],
          source: 'whatsmeow.GetGroupInfo'
        };
      }),
      getCommunityLinkedGroups: vi.fn(async () => {
        calls.push('linked-groups');
        return [{ chatId: 'child@g.us', displayName: 'Launch Crew' }];
      }),
      linkCommunityGroup: vi.fn(async () => {
        calls.push('link');
      }),
      setGroupDescription: vi.fn(async () => undefined),
      setGroupDisappearingMessages: vi.fn(async () => undefined),
      setGroupInfoAdminsOnly: vi.fn(async () => undefined),
      setGroupMessagesAdminsOnly: vi.fn(async () => undefined),
      setGroupAddMembersAdminsOnly: vi.fn(async () => undefined),
      setGroupMembershipApprovalMode: vi.fn(async () => undefined)
    };
    const groups = {
      registerCandidate: vi.fn(async () => {
        calls.push('attach');
      }),
      registerLinkedCommunityChild: vi.fn(async () => {
        calls.push('register');
      }),
      syncCurrentGroupMembers: vi.fn(async () => 1)
    };
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: groups as never,
      transport: transport as never,
      chatArchive: {} as never
    });

    await expect(ops.completeManagedCommunitySubgroup({
      unitId: 'scope-1',
      chatId: 'child@g.us',
      title: 'Launch Crew',
      requiredCreator: REQUIRED_CREATOR,
      participantWids: ['pending@lid'],
      parentCommunityWid: 'community@g.us',
      creationPolicy: defaultCommunitySubgroupCreationPolicy
    })).resolves.toMatchObject({
      created: {
        chatId: 'child@g.us',
        participants: {
          'pending@lid': {
            statusCode: 403,
            message: 'private invitation sent',
            isInviteV4Sent: true
          }
        }
      }
    });

    expect(transport.createCommunitySubgroupCandidate).not.toHaveBeenCalled();
    expect(transport.addParticipant).toHaveBeenCalledTimes(1);
    expect(transport.getGroupMetadataSnapshot).not.toHaveBeenCalled();
    expect(transport.getCommunityLinkedGroups).not.toHaveBeenCalled();
    expect(transport.linkCommunityGroup).toHaveBeenCalledWith(
      'child@g.us',
      'community@g.us',
      [CREATOR_EVIDENCE],
      [],
      { mutationPolicy: 'verify_only' }
    );
    expect(calls).toEqual([
      'attach',
      'participants',
      'link',
      'participants',
      'invite:pending@lid',
      'register'
    ]);
  });

  it('issues one link mutation then returns control for durable backoff while both readbacks remain absent', async () => {
    const calls: string[] = [];
    const linkError = new Error('community link verification pending');
    const transport = {
      createCommunitySubgroupCandidate: vi.fn(),
      getGroupParticipants: vi.fn(async () => participants('creator@lid')),
      addParticipant: vi.fn(),
      getGroupMetadataSnapshot: vi.fn(async () => {
        calls.push('metadata');
        return {
          chatId: 'child@g.us',
          metadataKeys: [],
          source: 'whatsmeow.GetGroupInfo'
        };
      }),
      getCommunityLinkedGroups: vi.fn(async () => {
        calls.push('linked-groups');
        return [];
      }),
      linkCommunityGroup: vi.fn(async () => {
        calls.push('link');
        throw linkError;
      }),
      setGroupDescription: vi.fn(),
      setGroupDisappearingMessages: vi.fn(),
      setGroupInfoAdminsOnly: vi.fn(),
      setGroupMessagesAdminsOnly: vi.fn(),
      setGroupAddMembersAdminsOnly: vi.fn(),
      setGroupMembershipApprovalMode: vi.fn()
    };
    const groups = {
      registerCandidate: vi.fn(async () => {
        calls.push('attach');
      }),
      registerLinkedCommunityChild: vi.fn(),
      syncCurrentGroupMembers: vi.fn()
    };
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: groups as never,
      transport: transport as never,
      chatArchive: {} as never
    });

    await expect(ops.completeManagedCommunitySubgroup({
      unitId: 'scope-1',
      chatId: 'child@g.us',
      title: 'Launch Crew',
      requiredCreator: REQUIRED_CREATOR,
      participantWids: ['creator@lid'],
      parentCommunityWid: 'community@g.us',
      creationPolicy: defaultCommunitySubgroupCreationPolicy
    })).rejects.toMatchObject({
      stage: 'link_parent',
      cause: linkError
    });

    expect(transport.getGroupMetadataSnapshot).not.toHaveBeenCalled();
    expect(transport.getCommunityLinkedGroups).not.toHaveBeenCalled();
    expect(transport.linkCommunityGroup).toHaveBeenCalledTimes(1);
    expect(groups.registerLinkedCommunityChild).not.toHaveBeenCalled();
    expect(calls).toEqual([
      'attach',
      'link'
    ]);
  });

  it('does not rederive a failed authoritative Baileys link result downstream', async () => {
    const linkError = new TransportCommunityLinkError(
      'link',
      'baileys',
      'child@g.us',
      'community@g.us',
      'acknowledged',
      [],
      new Error('community link verification pending'),
      'verify_only'
    );
    const transport = {
      createCommunitySubgroupCandidate: vi.fn(),
      getGroupParticipants: vi.fn(async () => participants('creator@lid')),
      addParticipant: vi.fn(),
      getGroupMetadataSnapshot: vi.fn(async () => ({
        chatId: 'child@g.us',
        metadataKeys: [],
        source: 'whatsmeow.GetGroupInfo'
      })),
      getCommunityLinkedGroups: vi.fn()
        .mockResolvedValueOnce([])
        .mockResolvedValue([{ chatId: 'child@g.us', displayName: 'Launch Crew' }]),
      linkCommunityGroup: vi.fn(async () => {
        throw linkError;
      }),
      setGroupDescription: vi.fn(),
      setGroupDisappearingMessages: vi.fn(),
      setGroupInfoAdminsOnly: vi.fn(),
      setGroupMessagesAdminsOnly: vi.fn(),
      setGroupAddMembersAdminsOnly: vi.fn(),
      setGroupMembershipApprovalMode: vi.fn()
    };
    const groups = {
      registerCandidate: vi.fn(),
      registerLinkedCommunityChild: vi.fn(),
      syncCurrentGroupMembers: vi.fn().mockResolvedValue(1)
    };
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: groups as never,
      transport: transport as never,
      chatArchive: {} as never
    });

    await expect(ops.completeManagedCommunitySubgroup({
      unitId: 'scope-1',
      chatId: 'child@g.us',
      title: 'Launch Crew',
      requiredCreator: REQUIRED_CREATOR,
      participantWids: ['creator@lid'],
      parentCommunityWid: 'community@g.us',
      creationPolicy: defaultCommunitySubgroupCreationPolicy
    })).rejects.toMatchObject({
      stage: 'link_parent',
      cause: linkError,
      recoveryDisposition: 'verify_only',
      mutationDisposition: 'acknowledged'
    });

    expect(transport.linkCommunityGroup).toHaveBeenCalledTimes(1);
    expect(transport.getGroupMetadataSnapshot).not.toHaveBeenCalled();
    expect(transport.getCommunityLinkedGroups).not.toHaveBeenCalled();
    expect(groups.registerLinkedCommunityChild).not.toHaveBeenCalled();
  });

  it('rejects resuming a subgroup linked to a different parent without relinking it', async () => {
    const transport = {
      createCommunitySubgroupCandidate: vi.fn(),
      getContactAliases: vi.fn(async (wid: string) => [wid]),
      getGroupParticipants: vi.fn(async () => participants('creator@lid')),
      addParticipant: vi.fn(),
      getGroupMetadataSnapshot: vi.fn(async () => ({
        chatId: 'child@g.us',
        linkedParent: 'other-community@g.us',
        metadataKeys: ['linkedParent'],
        source: 'whatsmeow.GetGroupInfo'
      })),
      getCommunityLinkedGroups: vi.fn(async () => []),
      linkCommunityGroup: vi.fn(async () => {
        throw new Error(
          'Subgroup child@g.us is already linked to parent community other-community@g.us; ' +
          'expected community@g.us.'
        );
      }),
      setGroupDescription: vi.fn(),
      setGroupDisappearingMessages: vi.fn(),
      setGroupInfoAdminsOnly: vi.fn(),
      setGroupMessagesAdminsOnly: vi.fn(),
      setGroupAddMembersAdminsOnly: vi.fn(),
      setGroupMembershipApprovalMode: vi.fn()
    };
    const groups = {
      registerCandidate: vi.fn(async () => undefined),
      registerLinkedCommunityChild: vi.fn(),
      syncCurrentGroupMembers: vi.fn()
    };
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: groups as never,
      transport: transport as never,
      chatArchive: {} as never
    });

    let failure: unknown;
    try {
      await ops.completeManagedCommunitySubgroup({
        unitId: 'scope-1',
        chatId: 'child@g.us',
        title: 'Launch Crew',
      requiredCreator: REQUIRED_CREATOR,
        participantWids: ['creator@lid'],
        parentCommunityWid: 'community@g.us',
        creationPolicy: defaultCommunitySubgroupCreationPolicy
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ManagedCommunitySubgroupProvisioningError);
    expect(failure).toMatchObject({
      stage: 'link_parent',
      provisioning: {
        created: {
          chatId: 'child@g.us',
          title: 'Launch Crew'
        },
        standaloneRegistered: true,
        attendeesReconciled: false,
        communityLinkConfirmed: false,
        linkedChildRegistered: false
      }
    });
    expect((failure as Error).message).toContain(
      'already linked to parent community other-community@g.us; expected community@g.us'
    );
    expect(groups.registerCandidate).toHaveBeenCalledWith('scope-1', 'child@g.us', 'Launch Crew');
    expect(transport.createCommunitySubgroupCandidate).not.toHaveBeenCalled();
    expect(transport.getCommunityLinkedGroups).not.toHaveBeenCalled();
    expect(transport.linkCommunityGroup).toHaveBeenCalledWith(
      'child@g.us',
      'community@g.us',
      [CREATOR_EVIDENCE],
      [],
      { mutationPolicy: 'verify_only' }
    );
    expect(groups.registerLinkedCommunityChild).not.toHaveBeenCalled();
  });

  it('fails before checkpoint when atomic candidate creation fails', async () => {
    const calls: string[] = [];
    const transport = {
      getGroupCapabilities: vi.fn(async () => capabilities()),
      setCommunityGroupCreateEveryoneAllowed: vi.fn(async () => undefined),
      setCommunityMemberAddEveryoneAllowed: vi.fn(async () => undefined),
      setGroupAddMembersAdminsOnly: vi.fn(async () => undefined),
      createCommunitySubgroupCandidate: vi.fn(async () => {
        calls.push('create-attendee');
        throw new Error('attendee create failed');
      }),
      linkCommunityGroup: vi.fn(async () => {
        calls.push('link');
      }),
      setGroupDescription: vi.fn(async () => undefined),
      setGroupDisappearingMessages: vi.fn(async () => undefined),
      setGroupInfoAdminsOnly: vi.fn(async () => undefined),
      setGroupMessagesAdminsOnly: vi.fn(async () => undefined),
      setGroupMembershipApprovalMode: vi.fn(async () => undefined)
    };
    const groups = {
      registerLinkedCommunityChild: vi.fn(async () => {
        calls.push('register');
      }),
      syncCurrentGroupMembers: vi.fn(async () => 1)
    };
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: groups as never,
      transport: transport as never,
      chatArchive: {} as never
    });

    await expect(provisionManagedCommunitySubgroupForTest(ops, {
      unitId: 'scope-1',
      title: 'Launch Crew',
      participantWids: ['creator@lid'],
      parentCommunityWid: 'community@g.us',
      creationPolicy: defaultCommunitySubgroupCreationPolicy
    })).rejects.toThrow('Failed while creating community subgroup candidate: attendee create failed');

    expect(transport.createCommunitySubgroupCandidate).toHaveBeenCalledTimes(1);
    expect(transport.createCommunitySubgroupCandidate).toHaveBeenCalledWith(
      'Launch Crew',
      'community@g.us',
      CREATOR_EVIDENCE
    );
    expect(transport.linkCommunityGroup).not.toHaveBeenCalled();
    expect(groups.registerLinkedCommunityChild).not.toHaveBeenCalled();
    expect(calls).toEqual(['create-attendee']);
  });

  it('links and registers a managed subgroup with zero attendees', async () => {
    const linkCommunityGroup = vi.fn(async () => undefined);
    const addParticipant = vi.fn();
    const registerLinkedCommunityChild = vi.fn(async () => undefined);
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: {
        registerCandidate: vi.fn(async () => undefined),
        registerLinkedCommunityChild,
        syncCurrentGroupMembers: vi.fn(async () => 0)
      } as never,
      transport: {
        linkCommunityGroup,
        addParticipant,
        getGroupParticipants: vi.fn(async () => participants('creator@c.us')),
        setCommunityGroupCreateEveryoneAllowed: vi.fn(async () => undefined),
        setCommunityMemberAddEveryoneAllowed: vi.fn(async () => undefined)
      } as never,
      chatArchive: {} as never
    });

    await expect(ops.completeManagedCommunitySubgroup({
      unitId: 'scope-1',
      chatId: 'child@g.us',
      title: 'Empty Crew',
      requiredCreator: REQUIRED_CREATOR,
      participantWids: [],
      parentCommunityWid: 'community@g.us',
      creationPolicy: defaultCommunitySubgroupCreationPolicy
    })).resolves.toMatchObject({
      created: {
        chatId: 'child@g.us',
        participants: {
          [REQUIRED_CREATOR.participantWid]: expect.objectContaining({
            requiredCreatorMembershipStatus: 'membership_confirmed'
          })
        }
      },
      participantCount: 0
    });

    expect(linkCommunityGroup).toHaveBeenCalledWith(
      'child@g.us',
      'community@g.us',
      [CREATOR_EVIDENCE],
      [],
      { mutationPolicy: 'verify_only' }
    );
    expect(addParticipant).not.toHaveBeenCalled();
    expect(registerLinkedCommunityChild).toHaveBeenCalledTimes(1);
  });

  it('records an authoritative identity failure after link verification and still registers the child', async () => {
    const calls: string[] = [];
    const registerLinkedCommunityChild = vi.fn(async () => {
      calls.push('register');
    });
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: {
        registerCandidate: vi.fn(async () => undefined),
        registerLinkedCommunityChild,
        syncCurrentGroupMembers: vi.fn(async () => 0)
      } as never,
      transport: {
        linkCommunityGroup: vi.fn(async () => {
          calls.push('link');
        }),
        addParticipant: vi.fn(),
        getGroupParticipants: vi.fn(async () => participants('creator@c.us')),
        setCommunityGroupCreateEveryoneAllowed: vi.fn(async () => undefined),
        setCommunityMemberAddEveryoneAllowed: vi.fn(async () => undefined)
      } as never,
      identityAddresses: {
        resolveStableIdentity: vi.fn(async (wid: string) => {
          calls.push('resolve');
          if (wid === 'creator@c.us') {
            return new IdentityAddressTestDouble([{
              wid: 'creator@c.us',
              identityId: 'identity:creator'
            }]).resolveStableIdentity(wid);
          }
          throw new Error('identity unavailable');
        })
      },
      chatArchive: {} as never
    });

    await expect(ops.completeManagedCommunitySubgroup({
      unitId: 'scope-1',
      chatId: 'child@g.us',
      title: 'Launch Crew',
      requiredCreator: REQUIRED_CREATOR,
      participantWids: ['unknown@lid'],
      parentCommunityWid: 'community@g.us',
      creationPolicy: defaultCommunitySubgroupCreationPolicy
    })).resolves.toMatchObject({
      created: {
        chatId: 'child@g.us',
        participants: {
          'unknown@lid': {
            message: expect.stringContaining('Authoritative identity resolution failed: identity unavailable'),
            isInviteV4Sent: false
          }
        }
      }
    });

    expect(calls.filter((call) => call !== 'resolve')).toEqual(['link', 'register']);
    expect(calls.filter((call) => call === 'resolve').length).toBeGreaterThan(0);
  });

  it('records a hard attendee add failure after link verification and still registers the child', async () => {
    const calls: string[] = [];
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: {
        registerCandidate: vi.fn(async () => undefined),
        registerLinkedCommunityChild: vi.fn(async () => {
          calls.push('register');
        }),
        syncCurrentGroupMembers: vi.fn(async () => 0)
      } as never,
      transport: {
        linkCommunityGroup: vi.fn(async () => {
          calls.push('link');
        }),
        getGroupParticipants: vi.fn(async () => participants('creator@c.us')),
        addParticipant: vi.fn(async (_chatId: string, participantWid: string) => {
          calls.push('add');
          expect(participantWid).toBe('member@lid');
          throw new Error('participant add rejected');
        }),
        setCommunityGroupCreateEveryoneAllowed: vi.fn(async () => undefined),
        setCommunityMemberAddEveryoneAllowed: vi.fn(async () => undefined)
      } as never,
      chatArchive: {} as never
    });

    await expect(ops.completeManagedCommunitySubgroup({
      unitId: 'scope-1',
      chatId: 'child@g.us',
      title: 'Launch Crew',
      requiredCreator: REQUIRED_CREATOR,
      participantWids: ['member@lid'],
      parentCommunityWid: 'community@g.us',
      creationPolicy: defaultCommunitySubgroupCreationPolicy
    })).resolves.toMatchObject({
      created: {
        chatId: 'child@g.us',
        participants: {
          'member@lid': {
            message: 'Participant add/invite failed: participant add rejected',
            isInviteV4Sent: false
          }
        }
      }
    });

    expect(calls).toEqual(['link', 'add', 'register']);
  });

  it('marks an already-absent managed group left without replaying history or mutating WhatsApp', async () => {
    const replayChatHistoryIfEligible = vi.fn();
    const markLeft = vi.fn(async () => 1);
    const transport = {
      getGroupMetadataSnapshot: vi.fn(async () => {
        throw new TransportGroupNotFoundError();
      }),
      getKnownGroups: vi.fn(),
      getGroupCapabilities: vi.fn(),
      getGroupParticipants: vi.fn(),
      removeParticipant: vi.fn(),
      unlinkCommunityGroup: vi.fn(),
      leaveGroup: vi.fn(),
      deleteChat: vi.fn()
    };
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(async () => ({ unitIds: ['scope-1'] })),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: { markLeft } as never,
      transport: transport as never,
      chatArchive: { replayChatHistoryIfEligible } as never
    });

    await expect(ops.dismantleManagedGroup({
      unitId: 'scope-1',
      chatId: 'missing@g.us'
    })).resolves.toMatchObject({
      chatId: 'missing@g.us',
      alreadyAbsent: true,
      removedWids: [],
      failedRemovals: [],
      archiveReplay: {
        notRunReason: 'group_not_found',
        fetched: 0,
        archived: 0
      },
      communityUnlinked: false,
      left: false,
      chatDeleted: false,
      managementMarkedLeft: true
    });

    expect(replayChatHistoryIfEligible).not.toHaveBeenCalled();
    expect(markLeft).toHaveBeenCalledWith('missing@g.us');
    expect(transport.getKnownGroups).not.toHaveBeenCalled();
    expect(transport.getGroupCapabilities).not.toHaveBeenCalled();
    expect(transport.getGroupParticipants).not.toHaveBeenCalled();
    expect(transport.removeParticipant).not.toHaveBeenCalled();
    expect(transport.unlinkCommunityGroup).not.toHaveBeenCalled();
    expect(transport.leaveGroup).not.toHaveBeenCalled();
    expect(transport.deleteChat).not.toHaveBeenCalled();
  });

  it('archives recent chat history before deleting a group for all members', async () => {
    const calls: string[] = [];
    let roster = [
      { wid: 'bot@c.us', isAdmin: true, isSuperAdmin: false },
      { wid: 'alice@c.us', isAdmin: false, isSuperAdmin: false }
    ];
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
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(async () => ({ unitIds: ['scope-1'] })),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: {
        markLeft: vi.fn(async () => {
          calls.push('markLeft');
          return 1;
        })
      } as never,
      transport: {
        ...joinLockMethods(calls),
        getKnownGroups: vi.fn(async () => {
          calls.push('knownGroups');
          return [];
        }),
        getCurrentBotWid: vi.fn(async () => 'bot@c.us'),
        getGroupCapabilities: vi.fn(async () => capabilities()),
        getGroupParticipants: vi.fn(async () => {
          calls.push('participants');
          return roster.map((participant) => ({ ...participant }));
        }),
        getGroupMetadataSnapshot: vi.fn(async () => {
          calls.push('metadata');
          return { chatId: 'event-group@g.us', metadataKeys: [], source: 'not-found' };
        }),
        removeParticipant: vi.fn(async (_chatId: string, wid: string) => {
          calls.push('remove');
          roster = roster.filter((participant) => participant.wid !== wid);
        }),
        unlinkCommunityGroup: vi.fn(async () => {
          calls.push('unlink');
        }),
        leaveGroup: vi.fn(async () => {
          calls.push('leave');
        }),
        deleteChat: vi.fn(async () => {
          calls.push('deleteChat');
          return true;
        })
      } as never,
      chatArchive: {
        replayChatHistoryIfEligible: vi.fn(async () => {
          calls.push('archive');
          return archiveReplay;
        })
      } as never
    });

    await expect(ops.dismantleManagedGroup({
      unitId: 'scope-1',
      chatId: 'event-group@g.us',
      reason: 'event cleanup'
    })).resolves.toMatchObject({
      chatId: 'event-group@g.us',
      removedWids: ['alice@c.us'],
      failedRemovals: [],
      archiveReplay,
      communityUnlinked: false,
      left: true,
      chatDeleted: true,
      managementMarkedLeft: true,
    });
    expect(calls).toEqual([
      'metadata',
      'archive',
      'approval',
      'participants',
      'remove',
      'participants',
      'leave',
      'deleteChat',
      'knownGroups',
      'knownGroups',
      'markLeft'
    ]);
  });

  it('does not mark management left while the authoritative live group list still returns the chat', async () => {
    const markLeft = vi.fn(async () => 1);
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(async () => ({ unitIds: ['scope-1'] })),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: {
        markLeft
      } as never,
      transport: {
        ...joinLockMethods(),
        getKnownGroups: vi.fn(async () => [{ chatId: 'event-group@g.us', displayName: 'Event Group' }]),
        getCurrentBotWid: vi.fn(async () => 'bot@c.us'),
        getGroupCapabilities: vi.fn(async () => capabilities()),
        getGroupParticipants: vi.fn(async () => [{ wid: 'bot@c.us', isAdmin: true, isSuperAdmin: false }]),
        getGroupMetadataSnapshot: vi.fn(async () => ({ chatId: 'event-group@g.us', metadataKeys: [], source: 'not-found' })),
        leaveGroup: vi.fn(async () => {}),
        deleteChat: vi.fn(async () => true)
      } as never,
      chatArchive: {
        replayChatHistoryIfEligible: vi.fn(async () => ({
          chatId: 'event-group@g.us',
          fetched: 0,
          considered: 0,
          archived: 0,
          skipped: 0,
          skippedReasons: {}
        }))
      } as never
    });

    await expect(ops.dismantleManagedGroup({
      unitId: 'scope-1',
      chatId: 'event-group@g.us'
    })).resolves.toMatchObject({
      left: false,
      chatDeleted: true,
      managementMarkedLeft: false,
      steps: expect.arrayContaining([
        expect.objectContaining({
          name: 'managementCleanup',
          status: 'skipped',
          message: 'Group still appears in the authoritative WhatsApp joined-group listing.'
        })
      ])
    });
    expect(markLeft).not.toHaveBeenCalled();
  });

  it('leaves a community child after the bot is last, then unlinks it, then deletes the local chat', async () => {
    const calls: string[] = [];
    let roster = [
      { wid: 'bot@c.us', isAdmin: true, isSuperAdmin: false },
      { wid: 'alice@c.us', isAdmin: false, isSuperAdmin: false }
    ];
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(async () => ({ unitIds: ['scope-1'] })),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: {
        markLeft: vi.fn(async () => {
          calls.push('markLeft');
          return 1;
        })
      } as never,
      transport: {
        ...joinLockMethods(calls),
        getKnownGroups: vi.fn(async () => {
          calls.push('knownGroups');
          return [];
        }),
        getCurrentBotWid: vi.fn(async () => 'bot@c.us'),
        getGroupCapabilities: vi.fn(async () => capabilities()),
        getGroupMetadataSnapshot: vi.fn(async () => {
          calls.push('metadata');
          return { chatId: 'event-group@g.us', linkedParent: 'community@g.us', metadataKeys: ['linkedParent'], source: 'chat.groupMetadata' };
        }),
        getGroupParticipants: vi.fn(async () => {
          calls.push('participants');
          return roster.map((participant) => ({ ...participant }));
        }),
        removeParticipant: vi.fn(async (_chatId: string, wid: string) => {
          calls.push('remove');
          roster = roster.filter((participant) => participant.wid !== wid);
        }),
        unlinkCommunityGroup: vi.fn(async () => {
          calls.push('unlink');
        }),
        leaveGroup: vi.fn(async () => {
          calls.push('leave');
        }),
        deleteChat: vi.fn(async () => {
          calls.push('deleteChat');
          return true;
        })
      } as never,
      chatArchive: {
        replayChatHistoryIfEligible: vi.fn(async () => {
          calls.push('archive');
          return {
            chatId: 'event-group@g.us',
            fetched: 0,
            considered: 0,
            archived: 0,
            skipped: 0,
            skippedReasons: {}
          };
        })
      } as never
    });

    await expect(ops.dismantleManagedGroup({
      unitId: 'scope-1',
      chatId: 'event-group@g.us'
    })).resolves.toMatchObject({
      linkedParentChatId: 'community@g.us',
      communityUnlinked: true,
      left: true,
      chatDeleted: true,
      managementMarkedLeft: true,
      steps: expect.arrayContaining([
        expect.objectContaining({
          name: 'managementCleanup',
          status: 'succeeded',
          details: expect.objectContaining({
            retainedForArchiveLineage: true
          })
        })
      ])
    });
    expect(calls).toEqual([
      'metadata',
      'archive',
      'approval',
      'participants',
      'remove',
      'participants',
      'leave',
      'unlink',
      'deleteChat',
      'knownGroups',
      'knownGroups',
      'markLeft'
    ]);
  });

  it('does not mutate group membership when archive replay fails', async () => {
    const getGroupParticipants = vi.fn();
    const removeParticipant = vi.fn();
    const leaveGroup = vi.fn();
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(async () => ({ unitIds: [] })),
        setChatArchivePolicy: vi.fn(async (policy) => policy)
      } as never,
      groups: {
        detach: vi.fn(),
        markLeft: vi.fn()
      } as never,
      transport: {
        getCurrentBotWid: vi.fn(async () => 'bot@c.us'),
        getGroupCapabilities: vi.fn(async () => capabilities()),
        getGroupParticipants,
        getGroupMetadataSnapshot: vi.fn(async () => ({ chatId: 'event-group@g.us', metadataKeys: [], source: 'not-found' })),
        removeParticipant,
        unlinkCommunityGroup: vi.fn(),
        leaveGroup
      } as never,
      chatArchive: {
        replayChatHistoryIfEligible: vi.fn(async () => {
          throw new Error('archive unavailable');
        })
      } as never
    });

    await expect(ops.dismantleManagedGroup({
      unitId: 'scope-1',
      chatId: 'event-group@g.us'
    })).rejects.toThrow('archive unavailable');
    expect(getGroupParticipants).not.toHaveBeenCalled();
    expect(removeParticipant).not.toHaveBeenCalled();
    expect(leaveGroup).not.toHaveBeenCalled();
  });

  it('stops before leave, unlink, and local deletion when participant removal fails', async () => {
    const leaveGroup = vi.fn();
    const unlinkCommunityGroup = vi.fn();
    const deleteChat = vi.fn(async () => true);
    const markLeft = vi.fn(async () => 1);
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(async () => ({ unitIds: ['scope-1'] })),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: {
        markLeft
      } as never,
      transport: {
        ...joinLockMethods(),
        getKnownGroups: vi.fn(async () => [{ chatId: 'event-group@g.us', displayName: 'Event Group' }]),
        getCurrentBotWid: vi.fn(async () => 'bot@c.us'),
        getGroupCapabilities: vi.fn(async () => capabilities()),
        getGroupMetadataSnapshot: vi.fn(async () => ({
          chatId: 'event-group@g.us',
          linkedParent: 'community@g.us',
          metadataKeys: ['linkedParent'],
          source: 'chat.groupMetadata'
        })),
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
        unlinkCommunityGroup,
        leaveGroup,
        deleteChat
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

    await expect(ops.dismantleManagedGroup({
      unitId: 'scope-1',
      chatId: 'event-group@g.us'
    })).resolves.toMatchObject({
      removedWids: ['alice@c.us'],
      failedRemovals: [{ wid: 'bob@c.us', reason: 'cannot remove bob' }],
      communityUnlinked: false,
      left: false,
      chatDeleted: false,
      managementMarkedLeft: false,
      steps: expect.arrayContaining([
        expect.objectContaining({ name: 'removeParticipants', status: 'partial' }),
        expect.objectContaining({ name: 'leaveGroup', status: 'skipped' }),
        expect.objectContaining({ name: 'deleteChat', status: 'skipped' })
      ])
    });
    expect(unlinkCommunityGroup).not.toHaveBeenCalled();
    expect(leaveGroup).not.toHaveBeenCalled();
    expect(deleteChat).not.toHaveBeenCalled();
    expect(markLeft).not.toHaveBeenCalled();
  });

  it('does not delete the local chat when community unlink fails after the bot leaves', async () => {
    const leaveGroup = vi.fn();
    const unlinkCommunityGroup = vi.fn(async () => {
      throw new Error('unlink rejected');
    });
    const deleteChat = vi.fn(async () => true);
    const markLeft = vi.fn(async () => 1);
    const ops = createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(async () => ({ unitIds: ['scope-1'] })),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: {
        markLeft
      } as never,
      transport: {
        ...joinLockMethods(),
        getKnownGroups: vi.fn(async () => []),
        getCurrentBotWid: vi.fn(async () => 'bot@c.us'),
        getGroupCapabilities: vi.fn(async () => capabilities()),
        getGroupMetadataSnapshot: vi.fn(async () => ({
          chatId: 'event-group@g.us',
          linkedParent: 'community@g.us',
          metadataKeys: ['linkedParent'],
          source: 'chat.groupMetadata'
        })),
        getGroupParticipants: vi.fn(async () => [
          { wid: 'bot@c.us', isAdmin: true, isSuperAdmin: false }
        ]),
        removeParticipant: vi.fn(),
        unlinkCommunityGroup,
        leaveGroup,
        deleteChat
      } as never,
      chatArchive: {
        replayChatHistoryIfEligible: vi.fn(async () => ({
          chatId: 'event-group@g.us',
          fetched: 0,
          considered: 0,
          archived: 0,
          skipped: 0,
          skippedReasons: {}
        }))
      } as never
    });

    await expect(ops.dismantleManagedGroup({
      unitId: 'scope-1',
      chatId: 'event-group@g.us'
    })).resolves.toMatchObject({
      linkedParentChatId: 'community@g.us',
      communityUnlinked: false,
      communityUnlinkFailed: 'unlink rejected',
      left: true,
      chatDeleted: false,
      managementMarkedLeft: true,
      steps: expect.arrayContaining([
        expect.objectContaining({ name: 'unlinkCommunity', status: 'failed', message: 'unlink rejected' }),
        expect.objectContaining({ name: 'managementCleanup', status: 'succeeded' })
      ])
    });
    expect(leaveGroup).toHaveBeenCalledWith('event-group@g.us');
    expect(deleteChat).not.toHaveBeenCalled();
    expect(markLeft).toHaveBeenCalledWith('event-group@g.us');
    expect(leaveGroup.mock.invocationCallOrder[0]).toBeLessThan(unlinkCommunityGroup.mock.invocationCallOrder[0]!);
  });
});

function joinLockMethods(calls?: string[]) {
  return {
    setGroupMembershipApprovalMode: vi.fn(async () => {
      calls?.push('approval');
    }),
    getGroupMembershipRequests: vi.fn(async () => []),
    rejectMembershipRequest: vi.fn(async () => undefined)
  };
}

function capabilities() {
  return {
    botIsMember: true,
    botIsAdmin: true,
    botIsSuperAdmin: false,
    canSend: true,
    canChangeInfo: true,
    canAddMembers: true,
    canRemoveMembers: true,
    canPromoteDemote: true,
    canDeleteMessages: true,
    canApproveMembers: true,
    canManageInvite: true,
    canSetSubject: true,
    canSetDescription: true
  };
}

function participants(...wids: string[]) {
  return wids.map((wid) => ({
    wid: wid === 'creator@c.us'
      ? CREATOR_EVIDENCE.targets.phoneNumberJid
      : wid === 'creator@lid'
        ? CREATOR_EVIDENCE.targets.storageJid
        : wid,
    isAdmin: false,
    isSuperAdmin: false
  }));
}

function groupSettingsReconciler(calls?: string[]) {
  return vi.fn(async (chatId: string) => {
    calls?.push(`settings:${chatId}`);
    return {
      changedFields: [],
      unchangedFields: []
    };
  });
}

function verifiedCommunitySubgroup<T extends {
  chatId: string;
  title: string;
  participants: Record<string, unknown>;
}>(
  created: T,
  parentCommunityJid = 'community@g.us',
  requiredCreator = REQUIRED_CREATOR
) {
  return {
    ...created,
    intendedParentCommunityJid: parentCommunityJid,
    requiredCreator
  };
}

function managedSubgroupPolicyHarness(
  setCommunityGroupCreateEveryoneAllowed: (chatId: string, enabled: boolean) => Promise<void>,
  setCommunityMemberAddEveryoneAllowed: (chatId: string, enabled: boolean) => Promise<void>
) {
  let childSequence = 0;
  const transport = {
    reconcileGroupSettings: groupSettingsReconciler(),
    getGroupCapabilities: vi.fn(async () => capabilities()),
    setCommunityGroupCreateEveryoneAllowed,
    setCommunityMemberAddEveryoneAllowed,
    setGroupAddMembersAdminsOnly: vi.fn(async () => undefined),
    createCommunitySubgroupCandidate: vi.fn(async (_title: string) => {
      childSequence += 1;
      return verifiedCommunitySubgroup({
        chatId: `child-${String(childSequence)}@g.us`,
        title: `Child ${String(childSequence)}`,
        participants: {}
      });
    }),
    addParticipant: vi.fn(async () => undefined),
    getGroupParticipants: vi.fn(async () => participants('creator@c.us')),
    linkCommunityGroup: vi.fn(async () => undefined),
    setGroupDescription: vi.fn(async () => undefined),
    setGroupDisappearingMessages: vi.fn(async () => undefined),
    setGroupInfoAdminsOnly: vi.fn(async () => undefined),
    setGroupMessagesAdminsOnly: vi.fn(async () => undefined),
    setGroupMembershipApprovalMode: vi.fn(async () => undefined)
  };
  const groups = {
    registerCandidate: vi.fn(async () => undefined),
    registerLinkedCommunityChild: vi.fn(async () => undefined),
    syncCurrentGroupMembers: vi.fn(async () => undefined)
  };
  return {
    ops: createPluginCommunityOperations({
      db: {} as never,
      whatsAppAccountId: 'profile-1',
      config: {} as never,
      runtimeConfig: {
        chatArchivePolicy: vi.fn(),
        setChatArchivePolicy: vi.fn()
      } as never,
      groups: groups as never,
      transport: transport as never,
      chatArchive: {} as never
    }),
    groups,
    transport
  };
}

function creatorReconciliationOperations(
  transport: Record<string, unknown>,
  extra: Pick<PluginCommunityOperationsDeps, 'translatorForIdentity'> = {}
) {
  let completedResult: RequiredGroupCreatorAddResult | undefined;
  const addParticipant = transport.addParticipant as ((chatId: string, participantWid: string) => Promise<{
    participantWid: string;
    status: 'added' | 'invited';
    statusCode?: number | undefined;
    message?: string | undefined;
    isInviteV4Sent: boolean;
  }>) | undefined;
  return createPluginCommunityOperations({
    db: {} as never,
    whatsAppAccountId: 'profile-1',
    config: {} as never,
    runtimeConfig: {
      chatArchivePolicy: vi.fn(),
      setChatArchivePolicy: vi.fn()
    } as never,
    groups: {
      registerCandidate: vi.fn(async () => undefined),
      registerLinkedCommunityChild: vi.fn(async () => undefined),
      syncCurrentGroupMembers: vi.fn(async () => 1)
    } as never,
    transport: {
      setCommunityGroupCreateEveryoneAllowed: vi.fn(async () => undefined),
      setCommunityMemberAddEveryoneAllowed: vi.fn(async () => undefined),
      claimRequiredGroupCreatorAdd: vi.fn(async () => completedResult
        ? {
            status: 'completed' as const,
            creatorIdentityId: REQUIRED_CREATOR.identityId,
            providerWid: CREATOR_EVIDENCE.targets.storageJid,
            result: { ...completedResult, replayed: true }
          }
        : {
            status: 'claimed_pre_execute' as const,
            creatorIdentityId: REQUIRED_CREATOR.identityId,
            providerWid: CREATOR_EVIDENCE.targets.storageJid,
            claimToken: 'test-creator-claim'
          }),
      addRequiredGroupCreatorOnce: vi.fn(async (
        chatId: string,
        creatorIdentityId: string,
        providerWid: string
      ) => {
        const participant = await addParticipant?.(chatId, providerWid) ?? {
          participantWid: providerWid,
          status: 'added' as const,
          isInviteV4Sent: false
        };
        completedResult = {
          creatorIdentityId,
          providerWid,
          providerObservation: { jid: providerWid },
          status: participant.status,
          ...(participant.statusCode !== undefined ? { statusCode: participant.statusCode } : {}),
          ...(participant.message ? { message: participant.message } : {}),
          ...(participant.status === 'invited'
            ? {
                actionReason: 'privacy_restriction' as const,
                inviteDeliveryStatus: 'sent' as const
              }
            : {}),
          isInviteV4Sent: participant.isInviteV4Sent,
          replayed: false
        };
        return completedResult;
      }),
      ...transport
    } as never,
    chatArchive: {} as never,
    ...extra
  });
}

function completeCreatorMembershipForTest(
  ops: ReturnType<typeof createPluginCommunityOperations>,
  participantsState: Parameters<
    ReturnType<typeof createPluginCommunityOperations>['completeManagedCommunitySubgroup']
  >[0]['participants']
) {
  return ops.reconcileManagedCommunitySubgroupCreator({
    unitId: 'scope-1',
    chatId: 'child@g.us',
    title: 'Launch Crew',
    requiredCreator: REQUIRED_CREATOR,
    participants: participantsState,
    parentCommunityWid: 'community@g.us'
  });
}

async function provisionManagedCommunitySubgroupForTest(
  ops: ReturnType<typeof createPluginCommunityOperations>,
  input: {
    unitId: string;
    title: string;
    description?: string | undefined;
    participantWids: string[];
    parentCommunityWid: string;
    creationPolicy: typeof defaultCommunitySubgroupCreationPolicy;
  }
) {
  const candidate = await ops.createManagedCommunitySubgroupCandidate({
    unitId: input.unitId,
    title: input.title,
    parentCommunityWid: input.parentCommunityWid,
    creatorIdentityId: 'identity:creator'
  });
  const creatorReconciled = await ops.reconcileManagedCommunitySubgroupCreator({
    unitId: input.unitId,
    chatId: candidate.created.chatId,
    title: candidate.created.title,
    requiredCreator: candidate.created.requiredCreator,
    participants: candidate.created.participants,
    parentCommunityWid: input.parentCommunityWid
  });
  await ops.configureManagedCommunitySubgroup({
    unitId: input.unitId,
    chatId: candidate.created.chatId,
    title: candidate.created.title,
    ...(input.description ? { description: input.description } : {}),
    requiredCreator: creatorReconciled.created.requiredCreator,
    participants: creatorReconciled.created.participants,
    parentCommunityWid: input.parentCommunityWid,
    creationPolicy: input.creationPolicy
  });
  return ops.completeManagedCommunitySubgroup({
    unitId: input.unitId,
    chatId: candidate.created.chatId,
    title: candidate.created.title,
    requiredCreator: creatorReconciled.created.requiredCreator,
    ...(input.description ? { description: input.description } : {}),
    participantWids: input.participantWids,
    participants: creatorReconciled.created.participants,
    parentCommunityWid: input.parentCommunityWid,
    creationPolicy: input.creationPolicy
  });
}

function provisionPolicyTestSubgroup(
  ops: ReturnType<typeof createPluginCommunityOperations>,
  title: string,
  creationPolicy: typeof defaultCommunitySubgroupCreationPolicy
): Promise<unknown> {
  return provisionManagedCommunitySubgroupForTest(ops, {
    unitId: 'scope-1',
    title,
    participantWids: ['creator@c.us'],
    parentCommunityWid: 'community@g.us',
    creationPolicy
  });
}

it('resolves an enrolled community and its announcements for a serving peer without a topology grant', async () => {
  const ops = createPluginCommunityOperationsImpl({
    runtimeBindingId: 'serving', whatsAppAccountId: 'serving', transport: {},
    db: {
      unit: { findFirst: async () => ({ rootChatId: 'root@g.us' }) },
      groupRegistry: { findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        if (where.topologyCoverageGrants || where.enrollmentStatus !== 'ENROLLED' || where.runtimeBindingId !== 'serving') return null;
        return { chatId: where.communityMetadata ? 'news@g.us' : where.chatId };
      } }
    }
  } as never);
  expect(await ops.communityGroupWidForUnit('unit')).toBe('root@g.us');
  expect(await ops.communityAnnouncementGroupWidForUnit('unit')).toBe('news@g.us');
});
