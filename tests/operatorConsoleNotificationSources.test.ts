import { describe, expect, it } from 'vitest';
import { APP_STATE_RECOVERY_NOTICE_MS, operatorConsoleOverview, operatorNotificationSnapshot } from '../src/platform/operatorConsole/overviewService';

describe('notification source snapshots', () => {
  it('ignores disabled sources and gives Health the same source IDs as open notifications', async () => {
    const registries = [
      { id: 'public', enabled: false, ok: false, lastError: 'Old error' },
      { id: 'local', lastStatus: 'disabled', ok: false },
      { id: 'verified', enabled: true, ok: true }
    ];
    const deps = {
      accountRuntimes: { launcherState: async () => ({ runtimes: [], accounts: [{ providerLinks: [] }] }) } as never,
      operations: {
        databaseStatus: async () => ({ ok: true }), auditRecent: async () => [],
        pluginStoreOverview: async () => ({ registries })
      } as never
    };
    expect(await operatorConsoleOverview(deps)).toMatchObject({ overallStatus: 'ok', plugins: { registryIssues: 0 }, incidents: [] });
    expect(await operatorNotificationSnapshot(deps)).toMatchObject({ incidents: [], completeDomains: expect.arrayContaining(['plugins']) });

    registries.push({ id: 'a', enabled: true, ok: false, lastError: 'Offline' }, { id: 'b', enabled: true, ok: false });
    const health = await operatorConsoleOverview(deps);
    const snapshot = await operatorNotificationSnapshot(deps);
    expect(health.plugins.registryIssues).toBe(2);
    expect(health.overallStatus).toBe('warning');
    expect(health.incidents).toEqual(snapshot.incidents);
    expect(snapshot.incidents).toMatchObject([
      { id: 'plugin-registry:a', detail: 'Offline' },
      { id: 'plugin-registry:b', detail: 'The plugin source could not be checked.' }
    ]);
  });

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

  it('raises a WhatsApp notice once an app state repair has waited on the primary device long enough', async () => {
    const profileName = 'Perfil de ensaio';
    const snapshotWith = async (requestedAt: string, pending = true) => operatorNotificationSnapshot({
      accountRuntimes: {
        launcherState: async () => ({ accounts: [{ whatsAppAccountId: 'account-a', displayName: profileName, providerLinks: [] }], launcher: {}, runtimes: [{
          runtimeBindingId: 'bot-a', whatsAppAccountId: 'account-a', envFile: '.env.a', whatsAppSessionId: 'session-a',
          runtimeBindingDisplayName: 'Sticker bot', bot: { running: true }, settings: {}, whatsappSession: {}
        }] }),
        whatsappConnectionStatus: async () => ({
          bridge: { healthReachable: true, bridgeActionAvailability: 'available' },
          runtimeStatus: { whatsappReady: true, state: 'ready', transport: {}, appStateRecovery: [
            { collection: 'regular_low', requestedAt, completedAt: null, error: null, pending }
          ] }
        })
      } as never,
      operations: {
        databaseStatus: async () => ({ ok: true, connected: true, migrated: true }),
        pluginStoreOverview: async () => ({ plugins: [] })
      } as never
    });
    const old = new Date(Date.now() - APP_STATE_RECOVERY_NOTICE_MS - 60_000).toISOString();
    const incident = (await snapshotWith(old)).incidents.find((candidate) => candidate.id === 'app-state-recovery-bot-a-regular_low');
    expect(incident).toMatchObject({ domain: 'whatsapp', severity: 'warning', title: 'WhatsApp needs the primary device' });
    expect(incident?.detail).toContain('favourite stickers');
    expect(incident?.detail).toContain('open this account in WhatsApp on the primary device');
    expect(incident?.detail).toContain(profileName);
    const recent = new Date(Date.now() - 5 * 60_000).toISOString();
    expect((await snapshotWith(recent)).incidents.map((candidate) => candidate.id)).not.toContain('app-state-recovery-bot-a-regular_low');
    expect((await snapshotWith(old, false)).incidents.map((candidate) => candidate.id)).not.toContain('app-state-recovery-bot-a-regular_low');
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
