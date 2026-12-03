import { afterEach, expect, it, vi } from 'vitest';
import { WhatsAppWebPeers, type ViewerMediaContext } from '../src/platform/operatorConsole/whatsappWebPeers';
import type { PermissionTarget } from '../src/platform/operatorConsole/whatsappWebPeers';
import { issueTurnServers, runtimeRequest } from '../src/platform/operatorConsole/whatsappWebRuntime';

vi.mock('../src/platform/operatorConsole/whatsappWebRuntime', async importOriginal => ({
  ...await importOriginal<typeof import('../src/platform/operatorConsole/whatsappWebRuntime')>(),
  issueTurnServers: vi.fn(async () => []), runtimeRequest: vi.fn(async () => ({ answer: 'fixture' }))
}));
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

function fixture() {
  const permissions = vi.fn(async (_origin: string, _granted: string[]) => {});
  const browser = { setPermissions: (granted: string[]) => permissions('https://web.whatsapp.com', granted) } as unknown as PermissionTarget;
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
it('rotates the native transport without dropping the existing capture grant', async () => {
  const { service, permissions } = fixture();
  const { id } = await service.create({ viewerId: 'viewer', kind: 'microphone' });
  await expect(service.restart(id, 'viewer')).rejects.toMatchObject({ statusCode: 403 });
  await service.answer(id, 'viewer', { offer: 'initial' });
  await expect(service.restart(id, 'other')).rejects.toMatchObject({ statusCode: 403 });
  let rejectOld!: (error: Error) => void;
  vi.mocked(runtimeRequest).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject; }));
  const oldHeartbeat = service.renew(id, 'viewer');
  expect((await service.restart(id, 'viewer')).id).toBe(id);
  await expect(service.restart(id, 'viewer')).rejects.toMatchObject({ statusCode: 403 });
  await service.answer(id, 'viewer', { offer: 'replacement' });
  rejectOld(new Error('Old native transport has closed'));
  await oldHeartbeat;
  expect(issueTurnServers).toHaveBeenCalledTimes(2);
  const paths = vi.mocked(runtimeRequest).mock.calls.filter(([method]) => method === 'POST').map(([, route]) => route);
  expect(new Set(paths).size).toBe(2);
  expect(permissions.mock.calls).toEqual([
    ['https://web.whatsapp.com', ['microphone']], ['https://web.whatsapp.com', ['microphone']]
  ]);
  await service.close(id, 'viewer');
  expect(permissions).toHaveBeenLastCalledWith('https://web.whatsapp.com', []);
});
it('expires capture when a replacement offer never arrives', async () => {
  vi.useFakeTimers();
  const { service, permissions } = fixture();
  const { id } = await service.create({ viewerId: 'viewer', kind: 'camera' });
  await service.answer(id, 'viewer', { offer: 'initial' });
  await service.restart(id, 'viewer');
  const rotation = vi.mocked(runtimeRequest).mock.calls.find(([method]) => method === 'PUT');
  expect(rotation?.[1]).toMatch(new RegExp('/' + id + '$'));
  const replacement = (rotation?.[2] as { replacementId: string }).replacementId;
  expect(replacement).not.toBe(id);
  await vi.advanceTimersByTimeAsync(30000);
  await service.renew(id, 'viewer');
  await vi.advanceTimersByTimeAsync(15001);
  expect(permissions).toHaveBeenLastCalledWith('https://web.whatsapp.com', []);
  expect(runtimeRequest).toHaveBeenLastCalledWith('DELETE', '/browsers/fixture/peers/' + replacement);
  await expect(service.answer(id, 'viewer', { offer: 'late' })).rejects.toMatchObject({ statusCode: 403 });
});
it('revokes capture on handoff while fresh credentials are being fetched', async () => {
  const { service, permissions } = fixture();
  const { id } = await service.create({ viewerId: 'viewer', kind: 'camera' });
  await service.answer(id, 'viewer', { offer: 'initial' });
  let finish!: (value: []) => void;
  vi.mocked(issueTurnServers).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const restart = service.restart(id, 'viewer');
  await service.revoke('viewer');
  finish([]);
  await expect(restart).rejects.toMatchObject({ statusCode: 403 });
  expect(permissions).toHaveBeenLastCalledWith('https://web.whatsapp.com', []);
  expect(vi.mocked(runtimeRequest).mock.calls.filter(([method]) => method === 'POST')).toHaveLength(1);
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
