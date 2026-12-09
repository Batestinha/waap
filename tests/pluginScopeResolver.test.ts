import { EnrollmentStatus, ManagementMode } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { PluginScopeResolver } from '../src/platform/pluginRuntime/runtime/pluginScopeResolver';

describe('PluginScopeResolver', () => {
  it('resolves enabled community inheritance as the effective parent scope', async () => {
    const db = {
      groupRegistry: {
        findUnique: vi.fn(async ({ where }: {
          where: { runtimeBindingId_chatId: { chatId: string } };
        }) => {
          const chatId = where.runtimeBindingId_chatId.chatId;
          if (chatId === 'child@g.us') {
            return {
              id: 'child-group',
              chatId,
              enrollmentStatus: EnrollmentStatus.ENROLLED,
              managementMode: ManagementMode.ASSIST,
              communityMetadata: {
                linkedParentChatId: 'community@g.us'
              },
              chatProfiles: [
                { botProfileId: 'community-scope', inheritedFromCommunityGroupId: 'community-group' },
                { botProfileId: 'child-scope', inheritedFromCommunityGroupId: null }
              ]
            };
          }
          return null;
        })
      },
      botProfile: {
        findMany: vi.fn(async () => [
          { id: 'child-scope', name: 'Subgroup', kind: 'GROUP', memberCollection: false },
          { id: 'community-scope', name: 'Community', kind: 'GROUP_BUNDLE', memberCollection: true }
        ]),
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) => {
          const parentScopeIdById: Record<string, string | null> = {
            'global-scope': null,
            'community-scope': 'global-scope',
            'child-scope': 'global-scope'
          };
          if (!(where.id in parentScopeIdById)) {
            return null;
          }
          return {
            id: where.id,
            parentScopeId: parentScopeIdById[where.id],
            whatsAppAccountId: 'test-bot'
          };
        })
      },
      chatProfile: {
        findMany: vi.fn(async ({ where }: {
          where: { botProfileId?: string; groupId?: string };
        }) =>
          where.botProfileId === 'child-scope'
            ? [{
                id: 'scope-group-child',
                groupId: 'child-group'
              }]
            : where.groupId === 'child-group'
              ? [{ id: 'scope-group-community', botProfileId: 'community-scope' }]
            : []
        )
      }
    };
    const resolver = new PluginScopeResolver(db as never, 'test-bot', 'test-bot');

    await expect(resolver.memberScopeFor('child-scope', async () => true)).resolves.toEqual({ id: 'community-scope', name: 'Community' });
    await expect(resolver.memberScopeFor('child-scope', async () => false)).resolves.toEqual({ id: 'child-scope', name: 'Subgroup' });
    await expect(resolver.resolveGroupScopes('child@g.us')).resolves.toEqual([
      {
        scopeId: 'community-scope',
        groupId: 'child-group',
        groupWid: 'child@g.us',
        managementMode: ManagementMode.MANAGE
      },
      {
        scopeId: 'child-scope',
        groupId: 'child-group',
        groupWid: 'child@g.us',
        managementMode: ManagementMode.MANAGE
      }
    ]);
    await expect(resolver.resolveEffectiveScopeIds('child-scope')).resolves.toEqual([
      'global-scope',
      'community-scope',
      'child-scope'
    ]);
  });

  it('lists groups covered by an effective ancestor scope', async () => {
    const db = {
      groupRegistry: {
        findMany: vi.fn(async () => [
          { chatId: 'child@g.us' },
          { chatId: 'other@g.us' }
        ]),
        findUnique: vi.fn(async ({ where }: {
          where: { runtimeBindingId_chatId: { chatId: string } };
        }) => {
          const chatId = where.runtimeBindingId_chatId.chatId;
          if (chatId === 'child@g.us') {
            return {
              id: 'child-group',
              chatId,
              enrollmentStatus: EnrollmentStatus.ENROLLED,
              managementMode: ManagementMode.MANAGE,
              communityMetadata: null,
              chatProfiles: [
                { botProfileId: 'child-scope' }
              ]
            };
          }
          if (chatId === 'other@g.us') {
            return {
              id: 'other-group',
              chatId,
              enrollmentStatus: EnrollmentStatus.ENROLLED,
              managementMode: ManagementMode.MANAGE,
              communityMetadata: null,
              chatProfiles: [
                { botProfileId: 'other-scope' }
              ]
            };
          }
          return null;
        })
      },
      botProfile: {
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) => {
          const parentScopeIdById: Record<string, string | null> = {
            'global-scope': null,
            'child-scope': 'global-scope',
            'other-scope': null
          };
          if (!(where.id in parentScopeIdById)) {
            return null;
          }
          return {
            id: where.id,
            parentScopeId: parentScopeIdById[where.id],
            whatsAppAccountId: 'test-bot'
          };
        })
      },
      chatProfile: {
        findMany: vi.fn(async () => [])
      }
    };
    const resolver = new PluginScopeResolver(db as never, 'test-bot', 'test-runtime');

    await expect(resolver.resolveGroupsForEffectiveScope('global-scope')).resolves.toEqual([
      {
        scopeId: 'child-scope',
        groupId: 'child-group',
        groupWid: 'child@g.us',
        managementMode: ManagementMode.MANAGE
      }
    ]);
  });
});
