import { PermissionEffect } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { parseCommand } from '../../../../src/adminBot/router/commandParser';
import { CommandRouter } from '../../../../src/adminBot/router/commandRouter';
import { I18nService } from '../../../../src/platform/i18n';
import { MockTransportAdapter, type GroupCapabilities } from '../../../../src/platform/transport/transportTypes';
import { communityPublisherPlugin } from '../../../../src/plugins/official/community-publisher';
import { registerCommunityPublisherCommands } from '../../../../src/plugins/official/community-publisher/commands';
import { createCommunityPublisherHooks } from '../../../../src/plugins/official/community-publisher/hooks';
import {
  COMMUNITY_PUBLISHER_PERMISSIONS,
  communityPublisherManifest
} from '../../../../src/plugins/official/community-publisher/manifest';
import { parseMentionPublish, parsePollArgs } from '../../../../src/plugins/official/community-publisher/parser';
import { commandHarness, normalizedMessage, runtimeContext } from './testUtils';

describe('official.community-publisher', () => {
  it('parses quoted and pipe poll syntax', () => {
    expect(parsePollArgs(['Lunch?', 'Tacos', 'Pizza'])).toEqual({
      ok: true,
      value: { question: 'Lunch?', options: ['Tacos', 'Pizza'] }
    });
    expect(parsePollArgs(['Lunch? | Tacos | Pizza'])).toEqual({
      ok: true,
      value: { question: 'Lunch?', options: ['Tacos', 'Pizza'] }
    });
  });

  it('creates poll publish actions for the configured announcement group', async () => {
    const harness = commandHarness(communityPublisherPlugin, {
      enabled: true,
      announcementGroupWid: 'announce@g.us',
      attribution: 'prefix'
    });

    const result = await harness.run('/publish poll "Lunch?" "Tacos" "Pizza"');

    expect(result.pluginActions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'audit.record',
        action: 'community-publisher.publish.requested'
      }),
      expect.objectContaining({
        type: 'message.sendPoll',
        chatId: 'announce@g.us',
        question: 'Posted for admin@c.us: Lunch?',
        options: ['Tacos', 'Pizza']
      })
    ]));
  });

  it('creates scheduled event publish actions', async () => {
    const harness = commandHarness(communityPublisherPlugin, {
      enabled: true,
      announcementGroupWid: 'announce@g.us',
      defaultTimezone: 'Europe/Lisbon'
    });

    const result = await harness.run('/publish event "Town hall" starts=2026-07-01T18:00:00+01:00 location="Main room"');

    expect(result.pluginActions).toContainEqual(expect.objectContaining({
      type: 'message.sendScheduledEvent',
      chatId: 'announce@g.us',
      event: expect.objectContaining({
        title: 'Town hall',
        location: 'Main room',
        timezone: 'Europe/Lisbon',
        description: 'Posted for admin@c.us'
      })
    }));
  });

  it('delegates only requested publish permissions through PermissionManager', async () => {
    const setOverride = vi.fn(async () => mutationResult());
    const router = commandRouter({
      setOverride,
      clearOverride: vi.fn(),
      listOverrides: vi.fn()
    });

    const result = await router.route({
      message: normalizedMessage({
        body: '/pub allow @123 poll',
        mentionedWids: ['123@c.us']
      }),
      command: requiredCommand('/pub allow @123 poll', ['123@c.us']),
      transport: new MockTransportAdapter(),
      actor: { wid: 'admin@c.us', aliases: ['admin@c.us'], fromMe: false }
    });

    expect(result.handled).toBe(true);
    expect(setOverride).toHaveBeenCalledWith({
      actorWid: 'admin@c.us',
      targetWid: '123@c.us',
      action: COMMUNITY_PUBLISHER_PERMISSIONS.publishPoll,
      effect: PermissionEffect.ALLOW,
      scopeId: 'scope-1',
      reason: 'community publisher delegation'
    });
    expect(setOverride).toHaveBeenCalledTimes(1);
  });

  it('publishes from bot mentions only when the caller has scoped publish permission', async () => {
    const hooks = createCommunityPublisherHooks({
      ...runtimeContext({
        pluginId: communityPublisherManifest.pluginId,
        manifest: communityPublisherManifest,
        config: {
          enabled: true,
          allowMentions: true,
          announcementGroupWid: 'announce@g.us'
        }
      }),
      explainPermission: vi.fn(async () => ({ allowed: true, reasons: ['ok'] })),
      botCapabilitiesFor: vi.fn(async () => capabilities())
    });

    const actions = await hooks.onMessage?.({
      pluginId: communityPublisherManifest.pluginId,
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'source@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date(),
      actorWid: 'user@c.us',
      botWid: 'bot@c.us',
      isCommandLike: false,
      message: normalizedMessage({
        id: 'mention-1',
        chatId: 'source@g.us',
        body: '@bot poll Lunch? | Tacos | Pizza',
        mentionedWids: ['bot@c.us']
      })
    });

    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendPoll',
      chatId: 'announce@g.us',
      question: 'Posted for user@c.us: Lunch?'
    }));
  });

  it('ignores non-bot mentions', async () => {
    const explainPermission = vi.fn();
    const hooks = createCommunityPublisherHooks({
      ...runtimeContext({
        pluginId: communityPublisherManifest.pluginId,
        manifest: communityPublisherManifest,
        config: {
          enabled: true,
          allowMentions: true,
          announcementGroupWid: 'announce@g.us'
        }
      }),
      explainPermission
    });

    const actions = await hooks.onMessage?.({
      pluginId: communityPublisherManifest.pluginId,
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'source@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date(),
      actorWid: 'user@c.us',
      botWid: 'bot@c.us',
      isCommandLike: false,
      message: normalizedMessage({
        body: '@someone poll Lunch? | Tacos | Pizza',
        mentionedWids: ['someone@c.us']
      })
    });

    expect(actions).toBeUndefined();
    expect(explainPermission).not.toHaveBeenCalled();
  });

  it('parses mention event requests with key-value options', () => {
    expect(parseMentionPublish(
      '@bot event "Town hall" starts=2026-07-01T18:00:00+01:00 location="Main room"',
      'Europe/Lisbon'
    )).toMatchObject({
      ok: true,
      value: {
        kind: 'event',
        event: {
          title: 'Town hall',
          location: 'Main room',
          timezone: 'Europe/Lisbon'
        }
      }
    });
  });
});

function commandRouter(permissions: {
  setOverride: ReturnType<typeof vi.fn>;
  clearOverride: ReturnType<typeof vi.fn>;
  listOverrides: ReturnType<typeof vi.fn>;
}): CommandRouter {
  const router = new CommandRouter({
    authorize: vi.fn(async () => ({
      allowed: true,
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE'
    }))
  } as never, undefined, false, new I18nService());
  registerCommunityPublisherCommands({
    router,
    permissions: permissions as never,
    config: {} as never,
    flowEngine: {} as never,
    queue: {} as never,
    i18n: new I18nService(),
    pluginId: communityPublisherManifest.pluginId,
    manifest: communityPublisherManifest,
    dataStore: {} as never,
    ephemeralStore: {} as never,
    configFor: async () => ({}),
    enabledFor: async () => true,
    setConfig: async () => undefined,
    enqueuePluginJob: async () => undefined
  });
  return router;
}

function requiredCommand(body: string, mentions: string[] = []) {
  const command = parseCommand(body, mentions);
  if (!command) {
    throw new Error(`Expected command for ${body}`);
  }
  return command;
}

function mutationResult() {
  return {
    ok: true,
    targetWid: '123@c.us',
    action: COMMUNITY_PUBLISHER_PERMISSIONS.publishPoll,
    effect: PermissionEffect.ALLOW,
    scopeId: 'scope-1',
    scopeName: 'Scope',
    reasonStored: false
  };
}

function capabilities(): GroupCapabilities {
  return {
    botIsMember: true,
    botIsAdmin: true,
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
