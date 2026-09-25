import { describe, expect, it } from 'vitest';
import { operatorNotificationSnapshot } from '../src/platform/operatorConsole/overviewService';

describe('notification source snapshots', () => {
  it('reports stalled assistant preparation as its own runtime incident', async () => {
    const snapshot = await operatorNotificationSnapshot({
      accountRuntimes: { launcherState: async () => ({ runtimes: [], accounts: [] }) } as never,
      operations: {
        databaseStatus: async () => ({ ok: true, connected: true, migrated: true }),
        pluginStoreOverview: async () => ({ plugins: [] }),
        assistantWorkflowHealth: async () => ({ stalled: 2, preparing: 2, undeliveredProposals: 0 })
      } as never
    });
    expect(snapshot.incidents).toContainEqual(expect.objectContaining({ id: 'assistant-workflows-stalled', domain: 'runtime' }));
  });
  it('collects every installed plugin issue and version without the dashboard limit', async () => {
    const snapshot = await operatorNotificationSnapshot({
      accountRuntimes: { launcherState: async () => ({ runtimes: [], accounts: [] }) } as never,
      operations: {
        databaseStatus: async () => ({ ok: true, connected: true, migrated: true }),
        pluginStoreOverview: async () => ({ plugins: Array.from({ length: 20 }, (_, index) => ({
          pluginId: `plugin-${index}`, name: `Plugin ${index}`, installed: true,
          compatible: false, updateAvailable: true, latestCompatibleVersion: '2.0.0'
        })) })
      } as never
    });
    expect(snapshot.incidents.filter((incident) => incident.id.startsWith('plugin-incompatible:'))).toHaveLength(20);
    expect(snapshot.incidents.filter((incident) => incident.id.endsWith(':2.0.0'))).toHaveLength(20);
  });

  it('reports bridge failures without interpreting unknown WhatsApp state as recovery', async () => {
    const snapshot = await operatorNotificationSnapshot({
      accountRuntimes: {
        launcherState: async () => ({ accounts: [], launcher: {}, runtimes: [{
          runtimeBindingId: 'bot-a', whatsAppAccountId: 'account-a', envFile: '.env.a',
          runtimeBindingDisplayName: 'Weather bot', bot: { running: true }, settings: {}, whatsappSession: {}
        }] }),
        whatsappConnectionStatus: async () => { throw new Error('Bridge offline'); }
      } as never,
      operations: {
        databaseStatus: async () => ({ ok: true, connected: true, migrated: true }),
        pluginStoreOverview: async () => ({ plugins: [] })
      } as never
    });
    expect(snapshot.incidents).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'runtime-bridge:bot-a', severity: 'warning' })]));
    expect(snapshot.completeDomains).not.toContain('whatsapp');
    expect(snapshot.completeDomains).not.toContain('plugins');
  });

  it('uses the running bot snapshot for skipped plugin warnings', async () => {
    const snapshot = await operatorNotificationSnapshot({
      accountRuntimes: {
        launcherState: async () => ({ accounts: [], launcher: {}, runtimes: [{
          runtimeBindingId: 'bot-a', whatsAppAccountId: 'account-a', envFile: '.env.a',
          runtimeBindingDisplayName: 'Weather bot', bot: { running: true }, settings: {}, whatsappSession: {}
        }] }),
        whatsappConnectionStatus: async () => ({
          bridge: { healthReachable: true, bridgeActionAvailability: 'available' },
          runtimeStatus: { whatsappReady: true, transport: {}, pluginRuntime: {
            skippedPlugins: [{ pluginId: 'vendor.weather', reason: 'Installed plugin artifact content changed' }]
          } }
        })
      } as never,
      operations: {
        databaseStatus: async () => ({ ok: true, connected: true, migrated: true }),
        pluginStoreOverview: async () => ({ plugins: [] })
      } as never
    });
    expect(snapshot.incidents).toContainEqual(expect.objectContaining({
      id: 'plugin-skipped:vendor.weather', detail: 'Installed plugin artifact content changed'
    }));
    expect(snapshot.completeDomains).toContain('plugins');
  });
});
