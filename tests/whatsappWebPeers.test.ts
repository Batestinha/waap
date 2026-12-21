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
  for (const kind of ['sound', 'microphone']) {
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
it.each([false, true])('keeps a decoded display when control ends (Primary: %s)', async primary => {
  const { service, change, context, permissions } = fixture();
  const controlling = { ...context, primary, primaryAudio: primary };
  change(controlling);
  const display = await service.create({ viewerId: 'viewer', kind: 'display' });
  const microphone = await service.create({ viewerId: 'viewer', kind: 'microphone' });
  try {
    await service.answer(display.id, 'viewer', { offer: 'display' });
    await service.answer(microphone.id, 'viewer', { offer: 'microphone' });
    await service.renew(display.id, 'viewer', true);
    change({ ...controlling, controller: false });
    await service.revoke('viewer', 'control');
    expect(service.hasDecodedDisplay('viewer')).toBe(true);
    await expect(service.renew(display.id, 'viewer', true)).resolves.toMatchObject({ leaseMs: 45000 });
    await expect(service.renew(microphone.id, 'viewer')).rejects.toMatchObject({ statusCode: 403 });
    expect(permissions).toHaveBeenLastCalledWith('https://web.whatsapp.com', []);
  } finally {
    await service.revoke();
  }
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
  const { id } = await service.create({ viewerId: 'viewer', kind: 'microphone' });
  await service.answer(id, 'viewer', { offer: 'initial' });
  await service.restart(id, 'viewer');
  expect(runtimeRequest).toHaveBeenLastCalledWith('DELETE', '/browsers/fixture/peers/' + id);
  await vi.advanceTimersByTimeAsync(30000);
  await service.renew(id, 'viewer');
  await vi.advanceTimersByTimeAsync(15001);
  expect(permissions).toHaveBeenLastCalledWith('https://web.whatsapp.com', []);
  await expect(service.answer(id, 'viewer', { offer: 'late' })).rejects.toMatchObject({ statusCode: 403 });
});
it('revokes capture on handoff while fresh credentials are being fetched', async () => {
  const { service, permissions } = fixture();
  const { id } = await service.create({ viewerId: 'viewer', kind: 'microphone' });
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
  await service.answer(mic.id, 'viewer', { offer: 'fixture' });
  expect(permissions).toHaveBeenLastCalledWith('https://web.whatsapp.com', ['microphone']);
  await vi.advanceTimersByTimeAsync(45001);
  expect(permissions).toHaveBeenLastCalledWith('https://web.whatsapp.com', []);
  await expect(service.renew(mic.id, 'viewer')).rejects.toMatchObject({ statusCode: 403 });
});
it('rejects removed viewer media operations', async () => {
  const { service } = fixture();
  for (const kind of ['camera', 'share']) {
    await expect(service.create({ viewerId: 'viewer', kind })).rejects.toThrow();
  }
  expect(runtimeRequest).not.toHaveBeenCalled();
});
it('routes Primary video to the proved viewport and rejects peers after the session changes', async () => {
  const { service, change, context } = fixture();
  const primary = { ...context, instance: 'android-viewport', primary: true, controller: true };
  change(primary);
  await expect(service.create({ viewerId: 'viewer', kind: 'microphone' })).rejects.toMatchObject({ statusCode: 403 });
  const display = await service.create({ viewerId: 'viewer', kind: 'display' });
  await service.answer(display.id, 'viewer', { offer: 'fixture' });
  expect(runtimeRequest).toHaveBeenCalledWith(
    'POST', '/primary-video/android-viewport/peers/' + display.id, expect.objectContaining({ kind: 'display' })
  );
  change({ ...primary, instance: 'next-android-viewport' });
  await expect(service.renew(display.id, 'viewer')).rejects.toMatchObject({ statusCode: 403 });
  await service.revoke();
});
it('replaces an abandoned display offer without affecting input devices', async () => {
  const { service } = fixture();
  const first = await service.create({ viewerId: 'viewer', kind: 'display' });
  await service.answer(first.id, 'viewer', { offer: 'first' });
  const mic = await service.create({ viewerId: 'viewer', kind: 'microphone' });
  await service.answer(mic.id, 'viewer', { offer: 'mic' });
  const replacement = await service.create({ viewerId: 'viewer', kind: 'display' });
  await expect(service.renew(first.id, 'viewer')).rejects.toMatchObject({ statusCode: 403 });
  await expect(service.renew(mic.id, 'viewer')).resolves.toMatchObject({ leaseMs: 45000 });
  await expect(service.answer(replacement.id, 'viewer', { offer: 'replacement' })).resolves.toEqual({ answer: 'fixture' });
  await service.revoke();
});

it('uses the latest size when a resize overlaps display setup before the viewer knows its peer ID', async () => {
  const { context } = fixture();
  const region = vi.fn(async () => ({ x: 0, y: 0, width: 878, height: 846 }));
  const service = new WhatsAppWebPeers(() => context, region);
  const restart = vi.fn();
  let ready!: () => void;
  vi.mocked(issueTurnServers).mockImplementationOnce(() => new Promise(resolve => { ready = () => resolve([]); }));
  const creating = service.create({ viewerId: 'viewer', kind: 'display' });
  await vi.waitFor(() => expect(issueTurnServers).toHaveBeenCalledOnce());
  region.mockResolvedValue({ x: 0, y: 0, width: 602, height: 619 });
  await service.resetDisplay(restart);
  ready();
  const { id } = await creating;
  expect(restart).not.toHaveBeenCalled();
  expect(region).not.toHaveBeenCalled();
  await service.answer(id, 'viewer', { offer: 'fixture' });
  expect(runtimeRequest).toHaveBeenCalledWith('POST', '/browsers/fixture/peers/' + id,
    expect.objectContaining({ region: { x: 0, y: 0, width: 602, height: 619 } }));
  await service.renew(id, 'viewer', true);
  await service.resetDisplay(restart);
  expect(restart).toHaveBeenCalledExactlyOnceWith('viewer', id);
  expect(service.hasDecodedDisplay('viewer')).toBe(false);
  await expect(service.renew(id, 'viewer')).rejects.toMatchObject({ statusCode: 403 });
});

it('still revokes a pending display offer when its viewer disconnects', async () => {
  const { service } = fixture();
  const { id } = await service.create({ viewerId: 'viewer', kind: 'display' });
  await service.resetDisplay(vi.fn());
  await service.revoke('viewer');
  await expect(service.answer(id, 'viewer', { offer: 'fixture' })).rejects.toMatchObject({ statusCode: 403 });
  expect(runtimeRequest).not.toHaveBeenCalled();
});
