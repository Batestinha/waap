import { expect, it, vi } from 'vitest';
import { notes } from '../examples/bot-plugins/examples';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';

it('projects only role names and labels, including plugins without any group capabilities', async () => {
  const { pluginId } = notes.manifest;
  const permission = pluginId + '.edit';
  const role = { key: 'editor', labelKey: pluginId + '.editor', descriptionKey: pluginId + '.editDescription', permissions: [permission] };
  const entry = {
    pluginId,
    packageManifestJson: JSON.parse(JSON.stringify({
      ...notes.manifest, schemaVersion: 3, entrypoint: 'index.js', description: 'Private notes',
      configSchema: undefined, requiredPermissions: [permission], roles: [role]
    })),
    manifestJson: { defaultMessages: { [role.labelKey]: 'Editor', private: 'unrelated' }, assignments: ['private'] }
  };
  const resolveRuntimeContext = vi.fn();
  const findMany = vi.fn(async () => [entry, { ...entry, pluginId: 'other.plugin' }]);
  const service = Object.assign(Object.create(OperatorConsoleOperationsService.prototype), {
    resolveRuntimeContext, db: { pluginInstallation: { findMany } }
  }) as OperatorConsoleOperationsService;
  await expect(service.machineReadRoles('bound')).resolves.toEqual({
    machineRead: true, roles: [{ name: pluginId + ':editor', label: 'Editor' }]
  });
  expect(resolveRuntimeContext).toHaveBeenCalledWith({ runtimeBindingId: 'bound' });
  expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { status: 'INSTALLED' } }));
  resolveRuntimeContext.mockRejectedValueOnce(new Error('Invalid runtime'));
  await expect(service.machineReadRoles('unknown')).rejects.toThrow('Invalid runtime');
  expect(findMany).toHaveBeenCalledTimes(1);
});
