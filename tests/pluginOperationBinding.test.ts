import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { PluginConsoleContext } from '../packages/plugin-sdk/src/console-operations';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';
import { pluginPackageManifestSchema } from '../src/platform/pluginRuntime/manager/pluginPackageManifest';

const pluginId = 'example.garden';
const runtime = { runtimeBindingId: 'binding', whatsAppAccountId: 'account' };
const operationId = pluginId + '.inspect';
const request = { runtimeBindingId: runtime.runtimeBindingId, scopeId: 'profile' };
const extension = { ...request, target: 'profile', targetId: 'profile', consoleExtension: 'view', profileId: 'profile' };

function fixture(path = ':scopeId') {
  const panel = { id: 'details', builderEndpoints: { state: '/api/v1/plugins/' + pluginId + '/' + path + '/operations/inspect' } };
  const manifest = { pluginId, operatorConsole: { panels: [panel], tools: [
    { id: 'view', targets: ['profile', 'installation', 'group'], panelIds: [panel.id] }
  ] } };
  const db = {
    pluginInstallation: { findFirst: async () => ({ packageManifestJson: manifest }) },
    dismantledChat: { findUnique: async () => null },
    groupRegistry: { findUnique: async () => ({ enrollmentStatus: 'ENROLLED', capabilitySnapshots: [],
      chatProfiles: [{ botProfileId: 'profile' }] }), findMany: async () => [{ chatId: 'chat', chatProfiles: [{ botProfileId: 'profile' }] }] },
    unitChat: { findUnique: async () => ({ unitId: 'unit', unit: { kind: 'GROUP', name: 'Garden' } }), findMany: async () => [{ chatId: 'chat', unitId: 'unit' }] },
    botProfile: { findFirst: vi.fn(async ({ where }) => where.id === 'profile' ? { id: where.id } : null) },
    unit: { findFirst: vi.fn(async ({ where }) => where.id === 'unit' ? { id: where.id } : null) }
  };
  const plugin = {
    manifest: { pluginId, consoleOperations: [{ operationId, access: 'read', authorization: 'operator', description: 'Inspect' }] },
    registerConsoleOperations: (context: PluginConsoleContext) => [{ operationId, handler: async (raw: unknown) => {
      const schema = z.object({ runtimeBindingId: z.string(), scopeId: z.string() });
      const payload = (path === ':scopeId' ? schema : schema.extend({ unitId: z.string() })).strict().parse(raw);
      await context.assertScope(payload.scopeId);
      return { payload, tool: context.tool, profileId: context.profileId, unitId: context.unitId };
    } }]
  };
  const manager = { isEnabled: vi.fn(async () => true), dataHomeFor: vi.fn() };
  const operations = Object.assign(Object.create(OperatorConsoleOperationsService.prototype), {
    db, resolveRuntimeContext: async () => runtime, configForRuntime: () => ({ PLUGIN_DATABASE_DIR: '/tmp' }),
    operatorConsolePublicOrigin: () => 'https://test.invalid',
    pluginStore: { consolePlugin: async () => ({ source: { plugin }, manager }) }
  }) as OperatorConsoleOperationsService;
  const invoke = async (payload: unknown) => {
    const parse = vi.spyOn(pluginPackageManifestSchema, 'safeParse').mockReturnValue({ success: true, data: manifest as never });
    try { return await operations.pluginOperation({ pluginId, operation: 'inspect', payload, access: 'read' }, runtime); }
    finally { parse.mockRestore(); }
  };
  return { invoke, db, manager };
}

describe('plugin operation bindings', () => {
  it('keeps a settings profile out of the unit directory and preserves the strict request', async () => {
    const { invoke, db } = fixture();
    expect(await invoke(request)).toMatchObject({ payload: request, profileId: 'profile', unitId: undefined });
    expect(db.unit.findFirst).not.toHaveBeenCalled();
  });

  it('uses the resolved unit for legacy scope fields without adding a wire key', async () => {
    const { invoke } = fixture();
    expect(await invoke(extension)).toMatchObject({ payload: { ...request, scopeId: 'unit' }, unitId: 'unit', profileId: 'profile' });
  });

  it('binds group tools to the serving chat and ignores a supplied domain', async () => {
    const { invoke } = fixture();
    const group = { ...extension, target: 'group', targetId: 'club@g.us', unitId: 'other' };
    expect(await invoke(group)).toMatchObject({ payload: { ...request, scopeId: 'unit' }, unitId: 'unit' });
    await expect(invoke({ ...group, profileId: 'unrelated' })).rejects.toMatchObject({ statusCode: 403 });
  });

  it('preserves the unit field for a declared unit endpoint', async () => {
    const { invoke } = fixture(':unitId');
    expect(await invoke({ ...extension, scopeId: '_target' })).toMatchObject({
      payload: { ...request, scopeId: 'unit', unitId: 'unit' }
    });
  });

  it('keeps the installation target distinct from the profile used for access and storage', async () => {
    const { invoke, manager } = fixture();
    expect(await invoke({ ...extension, target: 'installation', targetId: 'installation' })).toMatchObject({
      payload: request, tool: { targetId: 'installation', domainId: 'profile' }
    });
    expect(manager.dataHomeFor).toHaveBeenCalledWith(expect.anything(), undefined, 'profile');
  });

  it('rejects unserved units, mismatched targets and disabled profiles', async () => {
    const { invoke, manager } = fixture();
    await expect(invoke({ ...extension, unitId: 'other' })).rejects.toMatchObject({ statusCode: 403 });
    await expect(invoke({ ...extension, targetId: 'other' })).rejects.toMatchObject({ statusCode: 403 });
    manager.isEnabled.mockResolvedValue(false);
    await expect(invoke(extension)).rejects.toMatchObject({ statusCode: 403 });
  });
});
