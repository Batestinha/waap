import { describe, expect, it } from 'vitest';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/plugins/runtime/pluginEphemeralStore';
import { createModerationHooks } from '../../../../src/platform/plugins/official/moderation-basic/hooks';
import { evaluateMessageRules } from '../../../../src/platform/plugins/official/moderation-basic/ruleEngine';
import { parseModerationConfig } from '../../../../src/platform/plugins/official/moderation-basic/config';
import { countMessageInWindow } from '../../../../src/platform/plugins/official/moderation-basic/floodStore';
import { addWarning, listWarnings } from '../../../../src/platform/plugins/official/moderation-basic/warningStore';
import { moderationBasicPlugin } from '../../../../src/platform/plugins/official/moderation-basic';
import { moderationManifest } from '../../../../src/platform/plugins/official/moderation-basic/manifest';
import { commandHarness, MemoryPluginDataStore, normalizedMessage, runtimeContext } from './testUtils';

describe('official.moderation-basic', () => {
  it('handles link allowlist and blocklist rules case-insensitively', () => {
    const config = parseModerationConfig({
      linkPolicy: 'delete',
      allowedDomains: ['Allowed.com'],
      blockedDomains: ['Bad.Example']
    });

    expect(evaluateMessageRules(config, normalizedMessage({
      links: [{ raw: 'https://sub.allowed.com/x', url: 'https://sub.allowed.com/x', hostname: 'sub.allowed.com' }]
    }))).toHaveLength(0);
    expect(evaluateMessageRules(config, normalizedMessage({
      links: [{ raw: 'https://bad.example/x', url: 'https://bad.example/x', hostname: 'bad.example' }]
    }))).toEqual([expect.objectContaining({ source: 'link', policy: 'delete' })]);
  });

  it('matches banned phrases with safe case-insensitive substring checks', () => {
    const config = parseModerationConfig({
      bannedPhrases: ['Nope Phrase'],
      bannedPhrasePolicy: 'warn'
    });

    expect(evaluateMessageRules(config, normalizedMessage({ body: 'this has a nope phrase inside' })))
      .toEqual([expect.objectContaining({ source: 'phrase', policy: 'warn' })]);
  });

  it('counts flood messages inside the configured window', async () => {
    const ephemeralStore = new MemoryPluginEphemeralStore('official.moderation-basic');

    await expect(countMessageInWindow({
      ephemeralStore,
      scopeId: 'scope-1',
      userWid: 'user@c.us',
      windowSeconds: 20
    })).resolves.toBe(1);
    await expect(countMessageInWindow({
      ephemeralStore,
      scopeId: 'scope-1',
      userWid: 'user@c.us',
      windowSeconds: 20
    })).resolves.toBe(2);
  });

  it('keeps destructive actions out of dry-run decisions', async () => {
    const context = runtimeContext({
      pluginId: moderationManifest.pluginId,
      manifest: moderationManifest,
      config: {
        enabled: true,
        dryRun: true,
        linkPolicy: 'delete',
        blockedDomains: ['bad.example']
      }
    });
    const hooks = createModerationHooks(context);
    const actions = await hooks.onMessage?.({
      pluginId: moderationManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date(),
      message: normalizedMessage({
        links: [{ raw: 'https://bad.example', url: 'https://bad.example/', hostname: 'bad.example' }]
      }),
      actorWid: 'user@c.us',
      isCommandLike: false
    });

    expect(actions).toEqual([expect.objectContaining({ type: 'audit.record' })]);
    expect(actions).not.toContainEqual(expect.objectContaining({ type: 'message.delete' }));
  });

  it('plans removal when warning limit is reached and dry-run is disabled', async () => {
    const context = runtimeContext({
      pluginId: moderationManifest.pluginId,
      manifest: moderationManifest,
      config: {
        enabled: true,
        dryRun: false,
        warningLimit: 1,
        linkPolicy: 'remove-after-warning-limit',
        blockedDomains: ['bad.example']
      }
    });
    const hooks = createModerationHooks(context);
    const actions = await hooks.onMessage?.({
      pluginId: moderationManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date(),
      message: normalizedMessage({
        id: 'msg-remove',
        links: [{ raw: 'https://bad.example', url: 'https://bad.example/', hostname: 'bad.example' }]
      }),
      actorWid: 'user@c.us',
      isCommandLike: false
    });

    expect(actions).toContainEqual(expect.objectContaining({
      type: 'group.removeParticipant',
      userWid: 'user@c.us'
    }));
  });

  it('plans raid lock actions and unlock job', async () => {
    const context = runtimeContext({
      pluginId: moderationManifest.pluginId,
      manifest: moderationManifest,
      config: {
        enabled: true,
        dryRun: false,
        raid: {
          enabled: true,
          maxJoins: 1,
          windowSeconds: 120,
          lockDurationSeconds: 900,
          revokeInvite: true
        }
      }
    });
    const hooks = createModerationHooks(context);
    const actions = await hooks.onParticipantChange?.({
      pluginId: moderationManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date(),
      eventId: 'join-1',
      chatId: 'group@g.us',
      affectedWids: ['new@c.us'],
      action: 'join'
    });

    expect(actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'group.lockMessages' }),
      expect.objectContaining({ type: 'group.revokeInvite' }),
      expect.objectContaining({ type: 'plugin.enqueueJob', jobName: 'raid.unlock' })
    ]));
  });

  it('prunes expired warnings', async () => {
    const dataStore = new MemoryPluginDataStore();
    await addWarning({
      dataStore,
      scopeId: 'scope-1',
      userWid: 'user@c.us',
      reason: 'old',
      source: 'manual',
      ttlDays: 1,
      now: new Date('2026-01-01T00:00:00Z')
    });

    await expect(listWarnings(dataStore, 'scope-1', 'user@c.us', new Date('2026-01-03T00:00:00Z')))
      .resolves.toEqual([]);
  });

  it('supports /mod test through plugin commands', async () => {
    const harness = commandHarness(moderationBasicPlugin, {
      enabled: true,
      bannedPhrases: ['blocked words'],
      bannedPhrasePolicy: 'warn'
    });

    const result = await harness.run('/mod test these blocked words are not allowed');

    expect(result.text).toContain('phrase');
    expect(result.text).toContain('blocked words');
  });
});
