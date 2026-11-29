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
  await expect(check('official.send-group-history', 'first-child', 'a@g.us', 'member@lid')).resolves.toBe(true);
  preferences.set('first/member', false);
  await expect(check('official.send-group-history', 'other-child', 'b@g.us', 'member@lid')).resolves.toBe(false);
  await expect(check('official.send-group-history', 'elsewhere', 'c@g.us', 'member@lid')).resolves.toBe(true);
  reads.mockResolvedValue(false);
  await expect(check('official.send-group-history', 'elsewhere', 'c@g.us', 'member@lid')).resolves.toBe(false);
  enabled.mockResolvedValue(false);
  await expect(check('official.send-group-history', 'elsewhere', 'c@g.us', 'member@lid')).resolves.toBe(false);
});

it('asks the planning plugin at send time and keeps the host checks', async () => {
  const planner = vi.fn(async () => 'denied' as const);
  const reads = vi.fn(async () => true);
  const check = authorizeArrivalArchive({
    plugins: { isEnabled: async () => true, resolveConfig: async () => ({ config: { enabled: true } }) } as never,
    memberScope: async scope => ({ id: scope, name: scope }),
    covers: async (_scope, chat) => chat.endsWith('@g.us'), identityId: async () => 'member', canRead: reads, planner
  });
  await expect(check('test.courier', 'scope', 'a@g.us', 'member@lid')).resolves.toBe(false);
  expect(planner).toHaveBeenCalledWith('test.courier', { scopeId: 'scope', sourceChatId: 'a@g.us', recipientIdentityId: 'member', recipientWid: 'member@lid' });
  planner.mockResolvedValue('allowed' as never);
  await expect(check('test.courier', 'scope', 'a@g.us', 'member@lid')).resolves.toBe(true);
  reads.mockResolvedValue(false);
  await expect(check('test.courier', 'scope', 'a@g.us', 'member@lid')).resolves.toBe(false);
  planner.mockResolvedValue('unavailable' as never);
  reads.mockResolvedValue(true);
  // A planner without the hook keeps the historical Courier rule (Courier enabled and opted in here).
  await expect(check('test.courier', 'scope', 'a@g.us', 'member@lid')).resolves.toBe(true);
});
