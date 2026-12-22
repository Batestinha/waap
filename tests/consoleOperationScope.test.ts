import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { operationScope } from '../src/platform/operatorConsole/client/src/builders/operationScope';
import { endpointUrl } from '../src/platform/operatorConsole/client/src/builders/structuredList/endpoints';
import { missingExtensionUnit, resolveSettingsPanel, settingsUnit } from '../src/platform/operatorConsole/pluginExtensionContext';
import { consoleViewActionUrl } from '../packages/plugin-sdk/src/console-view';

const path = '/api/v1/plugins/test.example/:unitId/operations/view';
const selector = { profileId: 'profile-one', runtimeBindingId: 'binding-one' };

describe('plugin panel routes', () => {
  it('routes installation reads and actions without profile or runtime selectors', () => {
    const context = { profileId: 'installation', target: 'installation', targetId: 'installation', consoleExtension: 'accounts' };
    const scope = operationScope(context);
    expect(consoleViewActionUrl(path, { ...context, unitId: scope.unitId })).toBe(path.replace(':unitId', 'installation'));
    expect(scope.query).toEqual({ target: 'installation', targetId: 'installation', consoleExtension: 'accounts' });
    expect(operationScope({ ...context, ...selector }).unitId).toBe('_target');
  });
  it('binds settings to the selected profile, never to a profile ID in the unit slot', () => {
    const url = new URL(endpointUrl(path, selector)!, 'https://console.test');
    expect(url.pathname).toBe(path.replace(':unitId', '_target'));
    expect(Object.fromEntries(url.searchParams)).toEqual(selector);
    expect(endpointUrl(path + '?id=:item', selector)).toBeNull();
    expect(endpointUrl(path, { ...selector, unitId: 'a/b' })).toBe(path.replace(':unitId', 'a%2Fb') + '?runtimeBindingId=binding-one');
  });
  it('keeps extension context on nested endpoints and ordinary runtime context on host URLs', () => {
    const context = { ...selector, target: 'community', targetId: 'chat', consoleExtension: 'configure', contextKey: 'first' };
    const url = new URL(endpointUrl(path, context)!, 'https://console.test');
    expect(Object.fromEntries(url.searchParams)).toEqual(context);
    expect(endpointUrl('/api/host/:profileId', context)).toBe('/api/host/profile-one?runtimeBindingId=binding-one');
  });
  it('distinguishes a missing unit from other invalid input or permission failures', () => {
    const schema = z.object({ unitId: z.string().min(1) });
    expect(missingExtensionUnit(schema.safeParse({}).error)).toBe(true);
    expect(missingExtensionUnit(schema.safeParse({ unitId: '' }).error)).toBe(false);
    expect(missingExtensionUnit(schema.extend({ other: z.string() }).safeParse({}).error)).toBe(false);
    expect(missingExtensionUnit(Object.assign(new Error('Forbidden'), { statusCode: 403 }))).toBe(false);
  });
  it('keeps unserved profiles out of unit-only settings operations', async () => {
    for (const owner of [null, { unitId: 'u', retired: true }, { unitId: 'u', retired: false }]) {
      const db = { unitProfile: { findUnique: async () => owner }, unit: { findUnique: async () => null } } as never;
      expect(await settingsUnit(db, 'b', 'profile')).toBeNull();
      await expect(resolveSettingsPanel(db, 'b', { profileId: 'profile' })).rejects.toMatchObject({ statusCode: 403 });
    }
  });
});
