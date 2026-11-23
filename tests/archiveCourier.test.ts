import { expect, it, vi } from 'vitest';
import { authorizeArrivalArchive } from '../src/platform/chatArchive/archiveCourier';

it('applies the community opt-out on each automatic file across siblings and isolates other communities', async () => {
  const enabled = vi.fn(async () => true);
  const reads = vi.fn(async () => true);
  const preferences = new Map<string, boolean>();
  const check = authorizeArrivalArchive({
    plugins: { isEnabled: enabled, resolveConfig: async (_id: string, scope: string, actor?: string) => ({
      config: actor ? { automaticHistory: preferences.get(scope + '/' + actor) ?? true } : { enabled: true }
    }) } as never,
    memberScope: async scope => ({ id: scope === 'elsewhere' ? 'second' : 'first', name: scope }),
    covers: async (_scope, chat) => chat.endsWith('@g.us'), identityId: async () => 'member', canRead: reads
  });
  await expect(check('first-child', 'a@g.us', 'member@lid')).resolves.toBe(true);
  preferences.set('first/member', false);
  await expect(check('other-child', 'b@g.us', 'member@lid')).resolves.toBe(false);
  await expect(check('elsewhere', 'c@g.us', 'member@lid')).resolves.toBe(true);
  reads.mockResolvedValue(false);
  await expect(check('elsewhere', 'c@g.us', 'member@lid')).resolves.toBe(false);
  enabled.mockResolvedValue(false);
  await expect(check('elsewhere', 'c@g.us', 'member@lid')).resolves.toBe(false);
});
