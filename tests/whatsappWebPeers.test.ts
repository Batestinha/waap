import { afterEach, expect, it, vi } from 'vitest';
import type { Browser } from 'puppeteer';
import { WhatsAppWebPeers, type ViewerMediaContext } from '../src/platform/operatorConsole/whatsappWebPeers';
import { issueTurnServers, runtimeRequest } from '../src/platform/operatorConsole/whatsappWebRuntime';

vi.mock('../src/platform/operatorConsole/whatsappWebRuntime', async importOriginal => ({
  ...await importOriginal<typeof import('../src/platform/operatorConsole/whatsappWebRuntime')>(),
  issueTurnServers: vi.fn(async () => []), runtimeRequest: vi.fn(async () => ({ answer: 'fixture' }))
}));
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

function fixture() {
  const permissions = vi.fn(async () => {});
  const browser = { defaultBrowserContext: () => ({ overridePermissions: permissions }) } as unknown as Browser;
  let context: ViewerMediaContext | undefined = { connection: {}, browser, controller: true, instance: 'fixture' };
  return { service: new WhatsAppWebPeers(id => id === 'viewer' ? context : undefined, async () => ({ x: 0, y: 0, width: 390, height: 740 })),
    permissions, context, change: (next?: ViewerMediaContext) => { context = next; } };
}
it('binds the answer to the live connection and browser generation', async () => {
  const { service, change, context } = fixture();
  const { id } = await service.create({ viewerId: 'viewer', kind: 'sound' });
  await expect(service.answer(id, 'other', { offer: 'fixture' })).rejects.toMatchObject({ statusCode: 403 });
  change({ ...context, connection: {} });
  await expect(service.answer(id, 'viewer', { offer: 'fixture' })).rejects.toMatchObject({ statusCode: 403 });
  expect(runtimeRequest).not.toHaveBeenCalled();
  await service.revoke();
});
it('allows display for an observer and limits devices to the controller', async () => {
  const { service, change, context } = fixture();
  change({ ...context, controller: false });
  for (const kind of ['sound', 'microphone', 'camera', 'share']) {
    await expect(service.create({ viewerId: 'viewer', kind })).rejects.toMatchObject({ statusCode: 403 });
  }
  const { id } = await service.create({ viewerId: 'viewer', kind: 'display' });
  await service.answer(id, 'viewer', { offer: 'fixture' });
  expect(service.hasDecodedDisplay('viewer')).toBe(false);
  await service.renew(id, 'viewer', true);
  expect(service.hasDecodedDisplay('viewer')).toBe(true);
  await service.close(id, 'viewer');
  expect(service.hasDecodedDisplay('viewer')).toBe(false);
});
it('revokes a pending offer before a late native helper reply can grant access', async () => {
  const { service, permissions } = fixture();
  const { id } = await service.create({ viewerId: 'viewer', kind: 'microphone' });
  let finish!: (value: unknown) => void;
  vi.mocked(runtimeRequest).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const answering = service.answer(id, 'viewer', { offer: 'fixture' });
  await service.revoke('viewer');
  finish({ answer: 'fixture' });
  await expect(answering).rejects.toMatchObject({ statusCode: 403 });
  expect(permissions.mock.calls).toEqual([['https://web.whatsapp.com', []]]);
});
it('expires independent device grants and refuses forced relay without a relay credential', async () => {
  vi.useFakeTimers();
  const { service, permissions } = fixture();
  vi.mocked(issueTurnServers).mockResolvedValueOnce([]);
  await expect(service.create({ viewerId: 'viewer', kind: 'sound', relayOnly: true })).rejects.toThrow('Relay unavailable');
  const mic = await service.create({ viewerId: 'viewer', kind: 'microphone' });
  const camera = await service.create({ viewerId: 'viewer', kind: 'camera' });
  await service.answer(mic.id, 'viewer', { offer: 'fixture' });
  await service.answer(camera.id, 'viewer', { offer: 'fixture' });
  expect(permissions).toHaveBeenLastCalledWith('https://web.whatsapp.com', ['microphone', 'camera']);
  await service.close(mic.id, 'viewer');
  expect(permissions).toHaveBeenLastCalledWith('https://web.whatsapp.com', ['camera']);
  await vi.advanceTimersByTimeAsync(45001);
  expect(permissions).toHaveBeenLastCalledWith('https://web.whatsapp.com', []);
  await expect(service.renew(camera.id, 'viewer')).rejects.toMatchObject({ statusCode: 403 });
});
