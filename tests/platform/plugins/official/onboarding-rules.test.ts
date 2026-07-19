import { describe, expect, it } from 'vitest';
import { resolveCommandMetadata, type CommandMetadata } from '../../../../src/adminBot/router/commandMetadata';
import type { RegisteredCommand } from '../../../../src/adminBot/router/commandRouter';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { createOnboardingHooks } from '../../../../src/plugins/official/onboarding-rules/hooks';
import { generateCaptcha } from '../../../../src/plugins/official/onboarding-rules/captcha';
import {
  getCaptcha,
  hasPendingRules,
  setCaptcha,
  setPendingRules,
  setProbation
} from '../../../../src/plugins/official/onboarding-rules/onboardingStore';
import { onboardingManifest } from '../../../../src/plugins/official/onboarding-rules/manifest';
import { MemoryPluginDataStore, normalizedMessage, runtimeContext } from './testUtils';

describe('official.onboarding-rules', () => {
  it('generates welcome, rules, acceptance, captcha, and probation actions on arrival', async () => {
    const dataStore = new MemoryPluginDataStore();
    const context = runtimeContext({
      pluginId: onboardingManifest.pluginId,
      manifest: onboardingManifest,
      dataStore,
      config: {
        enabled: true,
        welcome: { enabled: true, message: 'Welcome, {user}.' },
        rules: { enabled: true, text: 'Be kind.', requireAcceptance: true },
        captcha: { enabled: true, ttlSeconds: 300 },
        probation: { enabled: true, durationSeconds: 60 }
      }
    });
    const hooks = createOnboardingHooks(context);

    const actions = await hooks.onParticipantChange?.({
      pluginId: onboardingManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date('2026-06-12T12:00:00Z'),
      eventId: 'join-1',
      chatId: 'group@g.us',
      affectedWids: ['new@c.us'],
      action: 'join'
    });

    expect(actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'message.sendText', text: 'Welcome, new@c.us.' }),
      expect.objectContaining({ type: 'message.sendText', text: 'Be kind.' }),
      expect.objectContaining({ type: 'plugin.enqueueJob', jobName: 'captcha.timeout' }),
      expect.objectContaining({ type: 'plugin.enqueueJob', jobName: 'probation.expire' })
    ]));
    await expect(hasPendingRules(dataStore, 'scope-1', 'new@c.us')).resolves.toBe(true);
  });

  it('clears pending rules after acceptance phrase', async () => {
    const dataStore = new MemoryPluginDataStore();
    await setPendingRules(dataStore, 'scope-1', 'user@c.us');
    const hooks = createOnboardingHooks(runtimeContext({
      pluginId: onboardingManifest.pluginId,
      manifest: onboardingManifest,
      dataStore,
      config: {
        enabled: true,
        rules: { requireAcceptance: true, acceptancePhrase: 'I agree' }
      }
    }));

    const actions = await hooks.onMessage?.({
      pluginId: onboardingManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date(),
      message: normalizedMessage({ body: 'i agree' }),
      actorWid: 'user@c.us',
      isCommandLike: false
    });

    expect(actions).toEqual([expect.objectContaining({ type: 'message.sendText', text: 'Rules accepted. Welcome.' })]);
    await expect(hasPendingRules(dataStore, 'scope-1', 'user@c.us')).resolves.toBe(false);
  });

  it('handles captcha success and failure', async () => {
    const ephemeralStore = new MemoryPluginEphemeralStore(onboardingManifest.pluginId);
    const challenge = generateCaptcha('scope-1', 'user@c.us', new Date('2026-06-12T12:00:00Z'));
    await setCaptcha(ephemeralStore, 'scope-1', 'user@c.us', challenge, 300);
    const hooks = createOnboardingHooks(runtimeContext({
      pluginId: onboardingManifest.pluginId,
      manifest: onboardingManifest,
      ephemeralStore,
      config: { enabled: true, captcha: { enabled: true } }
    }));

    await expect(hooks.onMessage?.({
      pluginId: onboardingManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date(),
      message: normalizedMessage({ body: '0000' }),
      actorWid: 'user@c.us',
      isCommandLike: false
    })).resolves.toEqual([expect.objectContaining({ text: 'Captcha did not match. Please try again.' })]);

    await expect(hooks.onMessage?.({
      pluginId: onboardingManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date(),
      message: normalizedMessage({ body: challenge.answer }),
      actorWid: 'user@c.us',
      isCommandLike: false
    })).resolves.toEqual([expect.objectContaining({ text: 'Captcha passed. Welcome.' })]);
    await expect(getCaptcha(ephemeralStore, 'scope-1', 'user@c.us')).resolves.toBeUndefined();
  });

  it('does not remove users on captcha timeout by default', async () => {
    const ephemeralStore = new MemoryPluginEphemeralStore(onboardingManifest.pluginId);
    await setCaptcha(ephemeralStore, 'scope-1', 'user@c.us', { answer: '1234', expiresAt: new Date().toISOString() }, 300);
    const hooks = createOnboardingHooks(runtimeContext({
      pluginId: onboardingManifest.pluginId,
      manifest: onboardingManifest,
      ephemeralStore,
      config: { enabled: true, captcha: { removeOnTimeout: false } }
    }));

    const actions = await hooks.onPluginJob?.({
      pluginId: onboardingManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date(),
      jobName: 'captcha.timeout',
      payload: { userWid: 'user@c.us', groupWid: 'group@g.us' },
      runAt: new Date()
    });

    expect(actions).toEqual([expect.objectContaining({ type: 'audit.record', action: 'onboarding.captcha.timeout' })]);
  });

  it('can plan removal on captcha timeout when explicitly configured', async () => {
    const ephemeralStore = new MemoryPluginEphemeralStore(onboardingManifest.pluginId);
    await setCaptcha(ephemeralStore, 'scope-1', 'user@c.us', { answer: '1234', expiresAt: new Date().toISOString() }, 300);
    const hooks = createOnboardingHooks(runtimeContext({
      pluginId: onboardingManifest.pluginId,
      manifest: onboardingManifest,
      ephemeralStore,
      config: { enabled: true, captcha: { removeOnTimeout: true } }
    }));

    const actions = await hooks.onPluginJob?.({
      pluginId: onboardingManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date(),
      jobName: 'captcha.timeout',
      payload: { userWid: 'user@c.us', groupWid: 'group@g.us' },
      runAt: new Date()
    });

    expect(actions).toContainEqual(expect.objectContaining({ type: 'group.removeParticipant', userWid: 'user@c.us' }));
  });

  it('plans membership auto-approval and auto-rejection actions', async () => {
    const approveHooks = createOnboardingHooks(runtimeContext({
      pluginId: onboardingManifest.pluginId,
      manifest: onboardingManifest,
      config: { enabled: true, membershipRequests: { autoApprove: true } }
    }));
    const rejectHooks = createOnboardingHooks(runtimeContext({
      pluginId: onboardingManifest.pluginId,
      manifest: onboardingManifest,
      config: { enabled: true, membershipRequests: { autoReject: true } }
    }));
    const event = {
      pluginId: onboardingManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE' as const,
      receivedAt: new Date(),
      eventId: 'req-1',
      chatId: 'group@g.us',
      affectedWids: ['user@c.us'],
      action: 'membership_request' as const
    };

    await expect(approveHooks.onParticipantChange?.(event))
      .resolves.toContainEqual(expect.objectContaining({ type: 'group.approveMembershipRequest' }));
    await expect(rejectHooks.onParticipantChange?.(event))
      .resolves.toContainEqual(expect.objectContaining({ type: 'group.rejectMembershipRequest' }));
  });

  it('clears probation on expiry job', async () => {
    const dataStore = new MemoryPluginDataStore();
    await setProbation(dataStore, 'scope-1', 'user@c.us', new Date(Date.now() + 1000));
    const hooks = createOnboardingHooks(runtimeContext({
      pluginId: onboardingManifest.pluginId,
      manifest: onboardingManifest,
      dataStore,
      config: { enabled: true }
    }));

    const actions = await hooks.onPluginJob?.({
      pluginId: onboardingManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date(),
      jobName: 'probation.expire',
      payload: { userWid: 'user@c.us', groupWid: 'group@g.us' },
      runAt: new Date()
    });

    expect(actions).toEqual([expect.objectContaining({ action: 'onboarding.probation.expired' })]);
  });

  it('sends an available newcomer guide privately by default', async () => {
    const hooks = createOnboardingHooks(runtimeContext({
      pluginId: onboardingManifest.pluginId,
      manifest: onboardingManifest,
      config: {
        enabled: true,
        welcome: { enabled: false },
        rules: { enabled: false },
        newcomerGuide: { enabled: true }
      },
      commandInventory: () => [
        guideCommand('reader', 'show', 'official.reader', 'scope.read', 0)
      ],
      catalog: enabledCatalog(),
      explainPermission: async (input) => ({ allowed: input.action === 'scope.read', reasons: [] })
    }));

    const actions = await hooks.onParticipantChange?.(arrivalEvent());
    const guideAction = actions?.find((action) =>
      action.type === 'message.sendText' &&
      action.text.includes('Here are the things I can help with in this group:')
    );

    expect(guideAction).toEqual(expect.objectContaining({
      type: 'message.sendText',
      chatId: 'new@c.us',
      text: expect.stringContaining('/reader show'),
      privateDeliveryFallback: {
        chatId: 'group@g.us',
        mentionedWids: ['new@c.us']
      }
    }));
  });

  it('can send the newcomer guide to the group', async () => {
    const hooks = createOnboardingHooks(runtimeContext({
      pluginId: onboardingManifest.pluginId,
      manifest: onboardingManifest,
      config: {
        enabled: true,
        welcome: { enabled: false },
        rules: { enabled: false },
        newcomerGuide: { enabled: true, delivery: 'group' }
      },
      commandInventory: () => [
        guideCommand('reader', 'show', 'official.reader', 'scope.read', 0)
      ],
      catalog: enabledCatalog(),
      explainPermission: async (input) => ({ allowed: input.action === 'scope.read', reasons: [] })
    }));

    const actions = await hooks.onParticipantChange?.(arrivalEvent());
    const guideAction = actions?.find((action) =>
      action.type === 'message.sendText' &&
      action.text.includes('/reader show')
    );

    expect(guideAction).toEqual(expect.objectContaining({
      type: 'message.sendText',
      chatId: 'group@g.us',
      text: expect.stringContaining('/reader show')
    }));
    expect(guideAction).not.toHaveProperty('privateDeliveryFallback');
  });

  it('applies newcomer guide exposure filters from plugin config', async () => {
    const hooks = createOnboardingHooks(runtimeContext({
      pluginId: onboardingManifest.pluginId,
      manifest: onboardingManifest,
      config: {
        enabled: true,
        welcome: { enabled: false },
        rules: { enabled: false },
        newcomerGuide: {
          enabled: true,
          exposureMode: 'selected',
          includeCommands: ['/reader show']
        }
      },
      commandInventory: () => [
        guideCommand('reader', 'show', 'official.reader', 'scope.read', 0),
        guideCommand('writer', 'show', 'official.writer', 'scope.read', 1)
      ],
      catalog: enabledCatalog(),
      explainPermission: async (input) => ({ allowed: input.action === 'scope.read', reasons: [] })
    }));

    const actions = await hooks.onParticipantChange?.(arrivalEvent());
    const guideAction = actions?.find((action) =>
      action.type === 'message.sendText' &&
      action.text.includes('Here are the things I can help with in this group:')
    );

    expect(guideAction).toEqual(expect.objectContaining({
      type: 'message.sendText',
      text: expect.stringContaining('/reader show')
    }));
    expect(guideAction).toEqual(expect.objectContaining({
      type: 'message.sendText',
      text: expect.not.stringContaining('/writer show')
    }));
  });

  it('does not send a newcomer guide when no commands are available to the user', async () => {
    const hooks = createOnboardingHooks(runtimeContext({
      pluginId: onboardingManifest.pluginId,
      manifest: onboardingManifest,
      config: {
        enabled: true,
        welcome: { enabled: false },
        rules: { enabled: false },
        newcomerGuide: { enabled: true }
      },
      commandInventory: () => [
        guideCommand('reader', 'config', 'official.reader', 'plugin.configure', 0)
      ],
      catalog: enabledCatalog(),
      explainPermission: async () => ({ allowed: false, reasons: [] })
    }));

    const actions = await hooks.onParticipantChange?.(arrivalEvent());

    expect(actions?.filter((action) => action.type === 'message.sendText')).toEqual([]);
  });
});

function arrivalEvent() {
  return {
    pluginId: onboardingManifest.pluginId,
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'group@g.us',
    managementMode: 'MANAGE' as const,
    receivedAt: new Date('2026-06-12T12:00:00Z'),
    eventId: 'join-guide',
    chatId: 'group@g.us',
    affectedWids: ['new@c.us'],
    action: 'join' as const
  };
}

function guideCommand(
  namespace: string,
  subcommand: string,
  pluginId: string,
  permission: string,
  registrationOrder: number
): RegisteredCommand {
  const metadata: CommandMetadata = {
    plane: 'group_operation',
    pluginId,
    permission,
    mutation: 'none',
    help: {
      familyKey: 'official.onboarding-rules.help.family',
      descriptionKey: 'official.onboarding-rules.help.command',
      usage: `/${namespace} ${subcommand}`
    }
  };
  return {
    namespace,
    subcommand,
    metadata: resolveCommandMetadata(metadata),
    registrationOrder
  };
}

function enabledCatalog() {
  return {
    listManifests: () => [],
    enabledFor: async () => true,
    configFor: async () => ({})
  };
}
