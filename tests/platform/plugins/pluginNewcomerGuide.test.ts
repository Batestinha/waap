import { describe, expect, it, vi } from 'vitest';
import { resolveCommandMetadata } from '../../../src/adminBot/router/commandMetadata';
import { createNewcomerGuideFor } from '../../../src/platform/pluginRuntime/runtime/pluginNewcomerGuide';

const member = {
  namespace: 'stickers',
  subcommand: 'send',
  registrationOrder: 0,
  metadata: resolveCommandMetadata({
    plane: 'group_operation',
    pluginId: 'official.stickers',
    permission: 'stickers.use',
    mutation: 'none',
    help: { familyKey: 'family.stickers', familyOrder: 10, order: 10, usage: '/stickers send', descriptionKey: 'description.send' }
  })
};
const catalog = { listManifests: () => [], enabledFor: async () => true, configFor: async () => ({}) };
const explainPermission = vi.fn(async () => ({ allowed: true, reasons: [] }));
const t = (key: string) => ({ 'family.stickers': 'Stickers', 'description.send': 'Get the stickers.' } as Record<string, string>)[key] ?? key;

describe('newcomer guide capability', () => {
  it('renders the member guide from the registered help data, in the identity language', async () => {
    const translatorForIdentity = vi.fn(async () => t);
    const guideFor = createNewcomerGuideFor({
      listEnabledUnits: async () => [{ unitId: 'scope-1' }],
      commands: () => [member],
      translatorForIdentity,
      catalog,
      explainPermission: explainPermission as never
    })('test.onboarding');
    expect(await guideFor({ unitId: 'scope-1', identityId: 'identity-x' })).toEqual([]);
    const guide = await guideFor({ unitId: 'scope-1', identityId: 'identity-x', groupId: 'group-1', groupWid: 'group@g.us' });
    expect(guide.join('\n')).toContain('/stickers send');
    expect(translatorForIdentity).toHaveBeenCalledWith('identity-x', 'scope-1');
  });

  it('is refused outside the plugin enabled scopes', async () => {
    const guideFor = createNewcomerGuideFor({
      listEnabledUnits: async () => [{ unitId: 'scope-1' }],
      commands: () => [member],
      translatorForIdentity: async () => t
    })('test.onboarding');
    await expect(guideFor({ unitId: 'other-scope', identityId: 'identity-x' })).rejects.toThrow('only available in scopes where the plugin is enabled');
  });

  it('maps family filters onto the guide exposure', async () => {
    const build = vi.fn(async (_input: { exposure?: unknown; maxEntries?: number | undefined }) => []);
    const guideFor = createNewcomerGuideFor({
      listEnabledUnits: async () => [{ unitId: 'scope-1' }],
      commands: () => [],
      translatorForIdentity: async () => t,
      build
    })('test.onboarding');
    await guideFor({ unitId: 'scope-1', identityId: 'i', includeFamilies: ['family.a'] });
    await guideFor({ unitId: 'scope-1', identityId: 'i', excludeFamilies: ['family.b'], maxEntries: 5 });
    await guideFor({ unitId: 'scope-1', identityId: 'i' });
    expect(build.mock.calls.map(([input]) => [input.exposure, input.maxEntries])).toEqual([
      [{ exposureMode: 'selected', includeFamilies: ['family.a'] }, undefined],
      [{ exposureMode: 'all-except', excludeFamilies: ['family.b'] }, 5],
      [{ exposureMode: 'available' }, undefined]
    ]);
  });
});
