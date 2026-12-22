import { describe, expect, it, vi } from 'vitest';
import {
  COMMUNITY_MEMBER_TAG_RECONCILE_JOB,
  createCommunityPermanentMemberTagHooks
} from '../../../../.cache/official-plugin-tests/community-permanent-member-tag/src/hooks';
import { communityPermanentMemberTagManifest } from '../../../../.cache/official-plugin-tests/community-permanent-member-tag/src/manifest';
import { historicalHookContext as runtimeContext } from './testUtils';
import { identityAddressResolution } from '../../../identityAddressTestDouble';
import { pluginParticipantIdentity } from '../../../../src/platform/pluginRuntime/runtime/pluginParticipantIdentity';

describe('official.community-permanent-member-tag', () => {
  it('restores its scope reconciliation jobs through the owner-bound queue on initial readiness', async () => {
    const enqueuePluginJob = vi.fn().mockResolvedValue(undefined);
    const context = runtimeContext({ pluginId: communityPermanentMemberTagManifest.pluginId,
      manifest: communityPermanentMemberTagManifest, config: {} });
    context.listEnabledScopes = async () => [{ scopeId: 'scope-retained', enabled: true }] as never;
    context.enqueuePluginJob = enqueuePluginJob;
    const hooks = createCommunityPermanentMemberTagHooks(context);
    await hooks.onRuntimeReady?.({ botIdentityId: 'bot-identity', firstReadyForIdentity: true, startupBeforeWorker: true });
    expect(enqueuePluginJob).toHaveBeenCalledExactlyOnceWith({ jobName: COMMUNITY_MEMBER_TAG_RECONCILE_JOB,
      scopeId: 'scope-retained', payload: { trigger: 'runtime-ready' } });
    await hooks.onRuntimeReady?.({ botIdentityId: 'bot-identity', firstReadyForIdentity: false, startupBeforeWorker: false });
    expect(enqueuePluginJob).toHaveBeenCalledOnce();
  });

  it('sets the configured member tag when a group becomes covered by a scope', async () => {
    const hooks = createCommunityPermanentMemberTagHooks(runtimeContext({
      pluginId: communityPermanentMemberTagManifest.pluginId,
      manifest: communityPermanentMemberTagManifest,
      config: {
        memberTag: 'Sou um bot.'
      }
    }));

    await expect(hooks.onGroupScopeCovered?.({
      pluginId: communityPermanentMemberTagManifest.pluginId,
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date('2026-07-13T10:00:00Z'),
      chatId: 'group@g.us',
      source: 'community-inheritance',
      communityGroupWid: 'community@g.us',
      linkedParentChatId: 'community@g.us',
      previousEnrollmentStatus: 'DISCOVERED',
      newEnrollmentStatus: 'ENROLLED'
    })).resolves.toEqual([{
      type: 'group.setMemberTag',
      groupWid: 'group@g.us',
      tag: 'Sou um bot.',
      reason: communityPermanentMemberTagManifest.pluginId
    }]);
  });

  it('reconciles all covered groups for an enabled scope using each group scope config', async () => {
    const hooks = createCommunityPermanentMemberTagHooks(runtimeContext({
      pluginId: communityPermanentMemberTagManifest.pluginId,
      manifest: communityPermanentMemberTagManifest,
      configFor: async (scopeId) => scopeId === 'scope-child'
        ? {
            memberTag: 'Child tag'
          }
        : {
            memberTag: 'Parent tag',
            exemptGroupChatIds: ['exempt@g.us']
          },
      coveredGroupsForScope: async (scopeId) => {
        expect(scopeId).toBe('scope-parent');
        return [
          {
            scopeId: 'scope-child',
            groupId: 'group-1',
            groupWid: 'group@g.us',
            managementMode: 'MANAGE'
          },
          {
            scopeId: 'scope-parent',
            groupId: 'group-2',
            groupWid: 'exempt@g.us',
            managementMode: 'MANAGE'
          }
        ];
      }
    }));

    await expect(hooks.onPluginJob?.({
      pluginId: communityPermanentMemberTagManifest.pluginId,
      scopeId: 'scope-parent',
      receivedAt: new Date('2026-07-14T10:00:00Z'),
      jobName: COMMUNITY_MEMBER_TAG_RECONCILE_JOB,
      payload: { trigger: 'runtime-ready' },
      runAt: new Date('2026-07-14T10:00:00Z')
    })).resolves.toEqual([{
      type: 'group.setMemberTag',
      groupWid: 'group@g.us',
      tag: 'Child tag',
      reason: communityPermanentMemberTagManifest.pluginId
    }]);
  });

  it('ignores unrelated plugin jobs', async () => {
    const hooks = createCommunityPermanentMemberTagHooks(runtimeContext({
      pluginId: communityPermanentMemberTagManifest.pluginId,
      manifest: communityPermanentMemberTagManifest,
      config: {
        memberTag: 'Sou um bot.'
      },
      coveredGroupsForScope: async () => {
        throw new Error('coveredGroupsForScope should not be called');
      }
    }));

    await expect(hooks.onPluginJob?.({
      pluginId: communityPermanentMemberTagManifest.pluginId,
      scopeId: 'scope-1',
      receivedAt: new Date('2026-07-14T10:00:00Z'),
      jobName: 'other-job',
      payload: {},
      runAt: new Date('2026-07-14T10:00:00Z')
    })).resolves.toBeUndefined();
  });

  it('sets the configured member tag when the bot joins a covered group', async () => {
    const hooks = createCommunityPermanentMemberTagHooks(runtimeContext({
      pluginId: communityPermanentMemberTagManifest.pluginId,
      manifest: communityPermanentMemberTagManifest,
      config: {
        memberTag: 'Sou um bot.',
        applyOnBotJoin: true
      }
    }));

    await expect(hooks.onParticipantChange?.({
      pluginId: communityPermanentMemberTagManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date('2026-07-13T10:00:00Z'),
      eventId: 'join-1',
      chatId: 'group@g.us',
      affectedIdentities: [participantIdentity('bot@c.us')],
      botIdentityIds: [participantIdentity('bot@c.us').identityId],
      action: 'join'
    })).resolves.toEqual([{
      type: 'group.setMemberTag',
      groupWid: 'group@g.us',
      tag: 'Sou um bot.',
      reason: communityPermanentMemberTagManifest.pluginId
    }]);
  });

  it('ignores non-bot participant changes and exempt groups', async () => {
    const hooks = createCommunityPermanentMemberTagHooks(runtimeContext({
      pluginId: communityPermanentMemberTagManifest.pluginId,
      manifest: communityPermanentMemberTagManifest,
      config: {
        memberTag: 'Sou um bot.',
        applyOnBotJoin: true,
        exemptGroupChatIds: ['exempt@g.us']
      }
    }));

    await expect(hooks.onParticipantChange?.({
      pluginId: communityPermanentMemberTagManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date('2026-07-13T10:00:00Z'),
      eventId: 'join-1',
      chatId: 'group@g.us',
      affectedIdentities: [participantIdentity('user@c.us')],
      botIdentityIds: [participantIdentity('bot@c.us').identityId],
      action: 'join'
    })).resolves.toBeUndefined();

    await expect(hooks.onParticipantChange?.({
      pluginId: communityPermanentMemberTagManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'exempt@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date('2026-07-13T10:00:00Z'),
      eventId: 'join-2',
      chatId: 'exempt@g.us',
      affectedIdentities: [participantIdentity('bot@c.us')],
      botIdentityIds: [participantIdentity('bot@c.us').identityId],
      action: 'join'
    })).resolves.toBeUndefined();
  });
});

function participantIdentity(wid: string) {
  return pluginParticipantIdentity(identityAddressResolution(wid));
}
