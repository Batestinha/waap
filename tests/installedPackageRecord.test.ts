import { describe, expect, it } from 'vitest';
import { installedPackageMatchesRecord } from '../src/platform/pluginRuntime/manager/installedPackageRecord';

describe('installed plugin package record vs the verified artifact', () => {
  // 12-01: IM 1.6.2, Chat Archive 1.1.1 and send-group-history 0.8.5 were installed by a 0.3.46 host, which dropped
  // `hostContracts`; 0.3.47 parsed the record with the default [] and the artifact with the declaration, and refused
  // to load all three (MFA readiness 503, two rolled-back releases).
  const recordRaw = { pluginId: 'official.integration-manager', version: '1.6.2', services: [{ serviceId: 's', methods: [] }] };
  const recordParsed = { ...recordRaw, hostContracts: [], workflowActions: [] };
  const onDisk = { ...recordRaw, hostContracts: [{ contract: 'host.workspace-registration.v1', priority: 10 }], workflowActions: [] };

  it('accepts fields the installing host could not record', () => {
    expect(installedPackageMatchesRecord(onDisk, recordParsed, recordRaw)).toBe(true);
  });

  it('accepts identical records', () => {
    expect(installedPackageMatchesRecord(recordParsed, recordParsed, recordRaw)).toBe(true);
  });

  it('refuses any change to a field the record holds, nested or top-level', () => {
    expect(installedPackageMatchesRecord({ ...onDisk, version: '1.6.3' }, recordParsed, recordRaw)).toBe(false);
    expect(installedPackageMatchesRecord({ ...onDisk, services: [{ serviceId: 'other', methods: [] }] }, recordParsed, recordRaw)).toBe(false);
    expect(installedPackageMatchesRecord({ ...onDisk, services: [] }, recordParsed, recordRaw)).toBe(false);
  });

  it('refuses a field the record held that the artifact dropped', () => {
    const { services: _services, ...dropped } = onDisk;
    expect(installedPackageMatchesRecord(dropped, recordParsed, recordRaw)).toBe(false);
  });
});

describe('allow-list of fields taken from the artifact', () => {
  it('names the tolerated paths and refuses unrecorded fields outside the allow-list', async () => {
    const { compareInstalledPackage } = await import('../src/platform/pluginRuntime/manager/installedPackageRecord');
    const raw = { pluginId: 'p', roles: [{ key: 'admin', permissions: ['x'] }] };
    const parsed = { ...raw, hostContracts: [] };
    const disk = { pluginId: 'p', roles: [{ key: 'admin', permissions: ['x'], administrator: true }],
      hostContracts: [{ contract: 'host.history-courier.v1' }] };
    expect(compareInstalledPackage(disk, parsed, raw)).toEqual({ matches: true, tolerated: ['roles.0.administrator', 'hostContracts'], refused: [] });
    expect(compareInstalledPackage({ ...disk, consentNeeded: ['camera'] }, parsed, raw))
      .toEqual({ matches: false, tolerated: ['roles.0.administrator', 'hostContracts'], refused: ['consentNeeded'] });
  });
});
