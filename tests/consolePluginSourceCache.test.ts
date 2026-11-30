import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearConsolePluginSourceCache, loadConsolePluginSource, loadVerifiedInstallation, warmConsolePluginSources } from '../src/platform/operatorConsole/consolePluginSource';

const { loadInstallation } = vi.hoisted(() => ({ loadInstallation: vi.fn() }));
vi.mock('../src/platform/pluginRuntime/manager/pluginRuntimeLoader', () => ({
  PluginRuntimeLoader: class { loadInstallation = loadInstallation; }
}));
vi.mock('../src/platform/pluginRuntime/registry', () => ({ BUNDLED_PLUGIN_SOURCES: [] }));

const artifact = '/app/data/plugin-installations/.artifacts/fixture.garden/1.0.0/' + 'a'.repeat(64) + '-' + 'b'.repeat(64);
const row = (overrides: Record<string, unknown> = {}) => ({ id: 'inst-1', pluginId: 'fixture.garden', version: '1.0.0', status: 'INSTALLED',
  installedPath: artifact, checksumSha256: 'a'.repeat(64), trustLevel: 'VERIFIED', sourceKind: 'ARCHIVE', packageManifestJson: {},
  installedAt: new Date('2026-11-30T00:00:00Z'), updatedAt: new Date('2026-11-30T00:00:00Z'), ...overrides });
const db = (rows: () => unknown[]) => ({ pluginInstallation: { findMany: vi.fn(async () => rows()) } }) as never;
const config = { PLUGIN_TRUST_POLICY: 'verified-only' } as never;
const record = { plugin: { manifest: { pluginId: 'fixture.garden' } }, packageDir: artifact };

afterEach(() => { clearConsolePluginSourceCache(); loadInstallation.mockReset(); });

describe('console plugin sources', () => {
  it('verifies an immutable artifact once per process and reuses that load until its row changes', async () => {
    loadInstallation.mockResolvedValue(record);
    let current = row();
    const source = db(() => [current]);
    await expect(loadConsolePluginSource(source, config, 'fixture.garden')).resolves.toBe(record);
    await Promise.all([loadConsolePluginSource(source, config, 'fixture.garden'), loadConsolePluginSource(source, config, 'fixture.garden')]);
    expect(loadInstallation).toHaveBeenCalledTimes(1);
    current = row({ updatedAt: new Date('2026-11-30T01:00:00Z') });
    await loadConsolePluginSource(source, config, 'fixture.garden');
    current = row({ id: 'inst-2', version: '1.0.1', installedPath: artifact.replace('1.0.0', '1.0.1') });
    await loadConsolePluginSource(source, config, 'fixture.garden');
    expect(loadInstallation).toHaveBeenCalledTimes(3);
  });

  it('checks a rejected installation again on the next read and refuses one being removed without loading it', async () => {
    loadInstallation.mockRejectedValueOnce(new Error('Installed plugin artifact content changed')).mockResolvedValueOnce(record);
    let current = [row()];
    const source = db(() => current);
    await expect(loadConsolePluginSource(source, config, 'fixture.garden')).resolves.toBeUndefined();
    await expect(loadConsolePluginSource(source, config, 'fixture.garden')).resolves.toBe(record);
    current = [row(), row({ id: 'inst-0', status: 'REMOVING' })];
    await expect(loadConsolePluginSource(source, config, 'fixture.garden')).resolves.toBeUndefined();
    expect(loadInstallation).toHaveBeenCalledTimes(2);
  });

  it('keeps checking mutable development directories on every read', async () => {
    loadInstallation.mockResolvedValue(record);
    const source = db(() => [row({ installedPath: '/srv/dev/fixture.garden', trustLevel: 'LOCAL_DEV' })]);
    await loadConsolePluginSource(source, config, 'fixture.garden');
    await loadConsolePluginSource(source, config, 'fixture.garden');
    expect(loadInstallation).toHaveBeenCalledTimes(2);
  });

  it('warms every installed plugin once, so a later read reuses the verified load', async () => {
    loadInstallation.mockResolvedValue(record);
    const source = db(() => [row()]);
    await expect(warmConsolePluginSources(source, config)).resolves.toBe(1);
    await loadConsolePluginSource(source, config, 'fixture.garden');
    expect(loadInstallation).toHaveBeenCalledTimes(1);
  });

  it('shares verified loads with the command inventory loader, which verifies each artifact once too', async () => {
    const loader = { loadInstallation: vi.fn(async () => record) } as never;
    await loadVerifiedInstallation(row() as never, loader, { allowLocalDev: false });
    await loadVerifiedInstallation(row() as never, loader, { allowLocalDev: false });
    await loadVerifiedInstallation(row({ installedPath: '/srv/dev/fixture.garden' }) as never, loader, { allowLocalDev: false });
    await loadVerifiedInstallation(row({ installedPath: '/srv/dev/fixture.garden' }) as never, loader, { allowLocalDev: false });
    expect((loader as unknown as { loadInstallation: { mock: { calls: unknown[] } } }).loadInstallation.mock.calls).toHaveLength(3);
  });
});
