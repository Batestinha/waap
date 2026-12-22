import { it, expect, vi } from 'vitest';
import { z } from 'zod';
import { loadOperatorConsoleConfig } from '../src/platform/operatorConsole/config';
import { ControlCatalogService } from '../src/platform/operatorConsole/controlCatalog';

it('reads, applies and rereads a plugin switch with the profile selected in Management Units', async () => {
  const pluginId = 'example.governor';
  const id = 'plugin.' + pluginId + '.enabled';
  const context = { runtimeBindingId: 'sender', profileId: 'profile-2' };
  const descriptor = { id, configurable: true, sensitivity: { sensitive: false }, ui: { widget: 'toggle' },
    schema: { type: 'boolean' }, storage: { kind: 'plugin-profile-config', pluginId, path: 'enabled' } } as const;
  const manifest = { pluginId, configSchema: z.object({ enabled: z.boolean().default(false) }) };
  let enabled = false;
  const profile = { id: context.profileId, parentProfileId: null, ownership: { unitId: 'community-1' } };
  const db = {
    runtimeBinding: { findUnique: async () => ({ id: 'sender', whatsAppAccountId: 'account' }) },
    botProfile: { findFirst: async ({ where }: { where: { id: string } }) => where.id === profile.id ? profile : null,
      findUnique: async () => profile },
    pluginInstance: {
      findUnique: async () => ({ enabled, configJson: { enabled } }),
      upsert: vi.fn(async ({ update }: { update: { enabled: boolean } }) => { enabled = update.enabled; })
    }
  };
  const catalog = new ControlCatalogService(loadOperatorConsoleConfig({ repoRoot: process.cwd(), env: process.env }), db as never);
  vi.spyOn(catalog, 'getControlDescriptor').mockResolvedValue(descriptor as never);
  vi.spyOn(catalog as never, 'pluginManifest').mockResolvedValue(manifest as never);
  const read = catalog.createReadSession(context);
  expect(await read(descriptor as never)).toMatchObject({ effectiveValue: false, validationWarnings: [] });
  const result = await catalog.patchControlWithResult(id, { ...context, value: true });
  expect(result).toMatchObject({ changed: true, auditContext: { profileId: profile.id }, control: { effectiveValue: true } });
  expect(result.auditContext.unitId).toBeUndefined();
  expect(db.pluginInstance.upsert).toHaveBeenCalledWith(expect.objectContaining({
    where: { pluginId_botProfileId: { pluginId, botProfileId: profile.id } },
    update: expect.objectContaining({ enabled: true, configJson: { enabled: true } })
  }));
  expect(await catalog.controlValue(id, context)).toMatchObject({ effectiveValue: true });
  await expect(catalog.patchControl(id, { ...context, profileId: 'community-1', value: false })).rejects.toThrow('Bot Profile not found');
  expect(enabled).toBe(true);
});
