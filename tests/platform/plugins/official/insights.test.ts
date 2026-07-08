import { describe, expect, it } from 'vitest';
import { createInsightsHooks, nextWeeklyReportRun } from '../../../../src/plugins/official/insights/hooks';
import { insightsManifest } from '../../../../src/plugins/official/insights/manifest';
import {
  getDailyInsights,
  incrementMessageInsights,
  userActivityKey
} from '../../../../src/plugins/official/insights/insightsStore';
import { renderInsightsReport } from '../../../../src/plugins/official/insights/reportRenderer';
import { I18nService } from '../../../../src/platform/i18n';
import { MemoryPluginDataStore, normalizedMessage, runtimeContext } from './testUtils';

describe('official.insights', () => {
  it('aggregates message metadata without storing message text', async () => {
    const dataStore = new MemoryPluginDataStore();
    const hooks = createInsightsHooks(runtimeContext({
      pluginId: insightsManifest.pluginId,
      manifest: insightsManifest,
      dataStore,
      config: { enabled: true }
    }));

    await hooks.onMessage?.({
      pluginId: insightsManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date('2026-06-12T12:00:00Z'),
      message: normalizedMessage({
        body: 'secret body with https://example.com',
        links: [{ raw: 'https://example.com', url: 'https://example.com/', hostname: 'example.com' }],
        hasMedia: true,
        mediaMimeType: 'image/png',
        isForwarded: true
      }),
      actorWid: 'user@c.us',
      isCommandLike: true
    });

    await expect(getDailyInsights(dataStore, 'scope-1', '2026-06-12')).resolves.toMatchObject({
      messageCount: 1,
      commandLikeCount: 1,
      linkCount: 1,
      linkMessageCount: 1,
      mediaCount: 1,
      forwardedCount: 1
    });
    expect(JSON.stringify(dataStore.values())).not.toContain('secret body');
  });

  it('hashes user keys when configured', async () => {
    const dataStore = new MemoryPluginDataStore();
    await incrementMessageInsights({
      dataStore,
      scopeId: 'scope-1',
      actorWid: 'user@c.us',
      hashUserIds: true,
      perUserActivity: true,
      isCommandLike: false,
      linkCount: 0,
      hasMedia: false,
      isForwarded: false,
      now: new Date('2026-06-12T12:00:00Z')
    });

    const stored = JSON.stringify(dataStore.values());
    expect(stored).toContain(userActivityKey('user@c.us', true));
    expect(stored).not.toContain('user@c.us');
  });

  it('aggregates participant change counters', async () => {
    const dataStore = new MemoryPluginDataStore();
    const hooks = createInsightsHooks(runtimeContext({
      pluginId: insightsManifest.pluginId,
      manifest: insightsManifest,
      dataStore,
      config: { enabled: true }
    }));

    await hooks.onParticipantChange?.({
      pluginId: insightsManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date('2026-06-12T12:00:00Z'),
      eventId: 'join-1',
      chatId: 'group@g.us',
      affectedWids: ['new@c.us'],
      action: 'join'
    });

    await expect(getDailyInsights(dataStore, 'scope-1', '2026-06-12'))
      .resolves.toMatchObject({ participantEvents: { join: 1 } });
  });

  it('renders concise text reports', () => {
    const i18n = new I18nService();
    i18n.registerDefaultCatalog(i18n.getDefaultLocale(), insightsManifest.messageNamespace, insightsManifest.defaultMessages);
    const t = i18n.translator(i18n.getDefaultLocale());
    const report = renderInsightsReport('Today', {
      scopeId: 'scope-1',
      date: '2026-06-12',
      messageCount: 2,
      commandLikeCount: 1,
      linkMessageCount: 1,
      linkCount: 3,
      mediaCount: 1,
      forwardedCount: 1,
      participantEvents: { join: 2 },
      updatedAt: new Date().toISOString()
    }, t);

    expect(report).toContain('Today');
    expect(report).toContain('Messages: 2');
    expect(report).toContain('join=2');
  });

  it('generates weekly report send and reschedule actions', async () => {
    const dataStore = new MemoryPluginDataStore();
    await incrementMessageInsights({
      dataStore,
      scopeId: 'scope-1',
      actorWid: 'user@c.us',
      hashUserIds: false,
      perUserActivity: true,
      isCommandLike: false,
      linkCount: 0,
      hasMedia: false,
      isForwarded: false,
      now: new Date('2026-06-12T12:00:00Z')
    });
    const hooks = createInsightsHooks(runtimeContext({
      pluginId: insightsManifest.pluginId,
      manifest: insightsManifest,
      dataStore,
      config: {
        enabled: true,
        reports: { weeklyEnabled: true, weeklyDay: 'mon', weeklyTime: '09:00' }
      }
    }));

    const actions = await hooks.onPluginJob?.({
      pluginId: insightsManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date(),
      jobName: 'weekly.report',
      payload: {},
      runAt: new Date('2026-06-12T12:00:00Z')
    });

    expect(actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'message.sendText', chatId: 'group@g.us' }),
      expect.objectContaining({ type: 'plugin.enqueueJob', jobName: 'weekly.report' })
    ]));
    const next = nextWeeklyReportRun('mon', '09:00', new Date(2026, 5, 12, 12, 0, 0));
    expect(next.getDay()).toBe(1);
    expect(next.getHours()).toBe(9);
  });
});
