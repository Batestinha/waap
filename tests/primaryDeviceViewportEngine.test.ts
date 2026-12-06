import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VIEWPORT_MESSAGE, type ViewportInput, type ViewportSession } from '../packages/primary-device-protocol/src';
import type { EngineHost } from '../src/platform/operatorConsole/whatsappWebEngine';
import { evdevCode, PrimaryDeviceViewportEngine, type PrimaryDeviceViewportClient } from '../src/platform/operatorConsole/primaryDeviceViewportEngine';
import { OperatorConsoleWhatsAppWebSessionService } from '../src/platform/operatorConsole/whatsappWebSessionService';

const ID = '6d0f4b1e-3c55-4f6f-9e4e-1a2b3c4d5e6f';

function frame(seq: number, width = 720, height = 1600): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32LE(seq, 0);
  head.writeUInt16LE(width, 4);
  head.writeUInt16LE(height, 6);
  return Buffer.concat([head, Buffer.from([0xff, 0xd8, 0xff, 0xd9])]);
}

/** The sidecar as the engine sees it, with the stream under the test's hand. */
function fakeDevice() {
  let session: ViewportSession = { id: ID, slot: 'u0a1', state: 'shown', control: false, detail: null };
  const sent: ViewportInput[][] = [];
  let receive: ((type: number, payload: Buffer) => void) | null = null;
  let ended: ((error: Error | null) => void) | null = null;
  const device = {
    viewport: vi.fn(async () => ({ available: true, width: 720, height: 1600, input: true, session: null })),
    inventory: vi.fn(async () => ({ slots: [] })),
    openViewport: vi.fn(async () => session),
    viewportControl: vi.fn(async (_id: string, control: boolean) => { session = { ...session, control }; return session; }),
    viewportInput: vi.fn(async (_id: string, events: ViewportInput[]) => { sent.push(events); return { accepted: true }; }),
    closeViewport: vi.fn(async () => ({ ...session, state: 'closed' as const })),
    viewportStream: vi.fn((_id: string, r: (type: number, payload: Buffer) => void, e: (error: Error | null) => void) => {
      receive = r;
      ended = e;
      return () => { receive = null; };
    })
  } satisfies PrimaryDeviceViewportClient;
  return {
    device, sent,
    push: (type: number, payload: Buffer) => receive?.(type, payload),
    state: (patch: Partial<ViewportSession>) => {
      session = { ...session, ...patch };
      receive?.(VIEWPORT_MESSAGE.session, Buffer.from(JSON.stringify(session)));
    },
    end: (error: Error | null) => ended?.(error)
  };
}

function fakeHost(controller: () => string | null) {
  return {
    frame: vi.fn(), failed: vi.fn(), error: vi.fn(), changed: vi.fn(), surfaceChanged: vi.fn(), clipboard: vi.fn(), link: vi.fn(),
    location: vi.fn(), notification: vi.fn(), displayReset: vi.fn(async () => undefined), controllerViewerId: controller
  } satisfies EngineHost;
}

describe('PrimaryDeviceViewportEngine', () => {
  it('relays frames as the console expects them and refuses input without control', async () => {
    const fake = fakeDevice();
    let controller: string | null = null;
    const host = fakeHost(() => controller);
    const engine = new PrimaryDeviceViewportEngine(fake.device, '491511234567', host);
    await engine.control(1);
    await engine.open({});
    expect(fake.device.openViewport).toHaveBeenCalledWith('491511234567');
    expect(engine.isOpen).toBe(true);
    expect(engine.onWhatsAppWeb()).toBe(false);
    expect(engine.proved()).toBe(true);
    fake.push(VIEWPORT_MESSAGE.frame, frame(1));
    expect(host.frame).toHaveBeenCalledWith({ data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'), width: 720, height: 1600 });
    expect(await engine.input(1, { kind: 'touch', type: 'start', x: 360, y: 800, elapsed: 0 })).toEqual({ accepted: false });
    expect(fake.sent).toHaveLength(0);

    controller = 'viewer-a';
    await engine.control(2);
    expect(fake.device.viewportControl).toHaveBeenCalledWith(ID, true);
    expect(await engine.input(1, { kind: 'touch', type: 'start', x: 360, y: 800 })).toEqual({ accepted: false });
    expect(await engine.input(2, { kind: 'touch', type: 'start', x: 360, y: 800 })).toEqual({ accepted: true });
    await engine.input(2, { kind: 'touch', type: 'end', samples: [{ x: 360, y: 400, elapsed: 10 }] });
    expect(fake.sent).toEqual([
      [{ kind: 'touch', action: 'down', x: 0.5, y: 0.5 }],
      [{ kind: 'touch', action: 'move', x: 0.5, y: 0.25 }, { kind: 'touch', action: 'up', x: 0.5, y: 0.25 }]
    ]);
  });

  it('takes control again on input after the sidecar let go of an idle viewer', async () => {
    const fake = fakeDevice();
    const engine = new PrimaryDeviceViewportEngine(fake.device, '491511234567', fakeHost(() => 'viewer-a'));
    await engine.control(1);
    await engine.open({});
    expect(fake.device.viewportControl).toHaveBeenCalledTimes(1);
    fake.state({ control: false });
    expect(await engine.input(1, { kind: 'key', type: 'down', key: 'Enter', code: 'Enter' })).toEqual({ accepted: true });
    expect(fake.device.viewportControl).toHaveBeenCalledTimes(2);
    expect(fake.sent).toEqual([[{ kind: 'key', code: 28, pressed: true }]]);
  });

  it('maps mouse, keys, text and Back; hover and Web-only input do nothing', async () => {
    const fake = fakeDevice();
    const engine = new PrimaryDeviceViewportEngine(fake.device, '491511234567', fakeHost(() => 'viewer-a'));
    await engine.control(1);
    await engine.open({});
    await engine.input(1, { kind: 'mouse', type: 'move', x: 10, y: 10, buttons: 0, button: 'none' });
    await engine.input(1, { kind: 'mouse', type: 'down', x: 72, y: 160, buttons: 1, button: 'left' });
    await engine.input(1, { kind: 'mouse', type: 'move', x: 72, y: 320, buttons: 1, button: 'left' });
    await engine.input(1, { kind: 'mouse', type: 'up', x: 72, y: 320, buttons: 0, button: 'left' });
    await engine.input(1, { kind: 'key', type: 'down', key: 'Enter', code: 'Enter' });
    await engine.input(1, { kind: 'key', type: 'down', key: 'Meta', code: 'MetaLeft' });
    await engine.input(1, { kind: 'insertText', text: 'olá' });
    await engine.input(1, { kind: 'compactBack' });
    await engine.input(1, { kind: 'compactNav' });
    expect(fake.sent).toEqual([
      [{ kind: 'touch', action: 'down', x: 0.1, y: 0.1 }],
      [{ kind: 'touch', action: 'move', x: 0.1, y: 0.2 }],
      [{ kind: 'touch', action: 'up', x: 0.1, y: 0.2 }],
      [{ kind: 'key', code: 28, pressed: true }],
      [{ kind: 'text', text: 'olá' }],
      [{ kind: 'key', code: 158, pressed: true }, { kind: 'key', code: 158, pressed: false }]
    ]);
    expect(evdevCode('KeyA')).toBe(30);
    expect(evdevCode('MetaLeft')).toBeNull();
    await expect(engine.action(1, 'viewer-a', { action: 'tree' })).rejects.toThrow(/not available on the primary device/);
  });

  it('coalesces wheel turns into whole-notch swipes', async () => {
    const fake = fakeDevice();
    let release!: () => void;
    fake.device.viewportInput.mockImplementationOnce(async (_id, events) => {
      fake.sent.push(events);
      await new Promise<void>((resolve) => { release = resolve; });
      return { accepted: true };
    });
    const engine = new PrimaryDeviceViewportEngine(fake.device, '491511234567', fakeHost(() => 'viewer-a'));
    await engine.control(1);
    await engine.open({});
    await engine.input(1, { kind: 'wheel', x: 360, y: 800, deltaY: 100 });
    for (let i = 0; i < 3; i++) await engine.input(1, { kind: 'wheel', x: 360, y: 800, deltaY: 100 });
    await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
    release();
    await vi.waitFor(() => expect(fake.sent).toHaveLength(2));
    expect(fake.sent).toEqual([[{ kind: 'scroll', x: 0.5, y: 0.5, steps: 1 }], [{ kind: 'scroll', x: 0.5, y: 0.5, steps: 3 }]]);
  });

  it('reports busy and failure to the console, and closes the device session', async () => {
    const fake = fakeDevice();
    const host = fakeHost(() => null);
    const engine = new PrimaryDeviceViewportEngine(fake.device, '491511234567', host);
    await engine.control(1);
    await engine.open({});
    fake.state({ state: 'busy', detail: 'The primary device is running another step.' });
    expect(engine.status()).toEqual({ display: 'primary-device', deviceState: 'busy', deviceDetail: 'The primary device is running another step.', deviceControl: false });
    expect(engine.proved()).toBe(false);
    expect(host.surfaceChanged).toHaveBeenCalled();
    fake.state({ state: 'shown', detail: null });
    expect(engine.proved()).toBe(true);
    fake.end(new Error('socket closed'));
    expect(host.failed).toHaveBeenCalledWith(expect.stringContaining('socket closed'));
    expect(engine.isOpen).toBe(false);

    const second = fakeDevice();
    const quiet = fakeHost(() => null);
    const closing = new PrimaryDeviceViewportEngine(second.device, '491511234567', quiet);
    await closing.open({});
    await closing.close();
    expect(second.device.closeViewport).toHaveBeenCalledWith(ID);
    second.end(null);
    expect(quiet.failed).not.toHaveBeenCalled();
  });
});

describe('the console viewer on the primary device', () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
  function db() {
    const localAuthPath = mkdtempSync(path.join(tmpdir(), 'wabp-device-viewer-'));
    roots.push(localAuthPath);
    return {
      botSetting: { findUnique: vi.fn(async () => null) },
      auditLog: { create: vi.fn(async (args: { data: unknown }) => ({ id: 'audit', ...args.data as object })) },
      whatsAppSession: {
        findUnique: vi.fn(async () => ({ localAuthPath, account: { id: 'account-1', identityId: 'identity-1', wid: '491511234567@c.us', phoneNumber: '+49 151 1234567' } }))
      },
      whatsAppAccount: { update: vi.fn(async () => ({})) },
      whatsAppProviderLink: { upsert: vi.fn(async () => ({})) }
    };
  }

  it('shows the device for an account it holds, without starting a browser or recording a Web link', async () => {
    const fake = fakeDevice();
    fake.device.inventory.mockResolvedValue({ slots: [{ number: '491511234567', state: 'registered' }] } as never);
    const launch = vi.fn();
    const rows = db();
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, rows as never, { launch } as never, fake.device);
    const status = await service.start({ whatsAppSessionId: 'session-a' });
    expect(launch).not.toHaveBeenCalled();
    expect(fake.device.openViewport).toHaveBeenCalledWith('491511234567');
    expect(status).toMatchObject({ running: true, display: 'primary-device', deviceState: 'shown', identityStatus: 'matched', mediaAvailable: false });
    expect(rows.whatsAppProviderLink.upsert).not.toHaveBeenCalled();

    await service.setControl({ whatsAppSessionId: 'session-a', viewerId: 'desktop', mode: 'interactive' });
    expect(fake.device.viewportControl).toHaveBeenCalledWith(ID, true);
    expect(await service.dispatchInput({ viewerId: 'desktop', kind: 'touch', type: 'start', x: 360, y: 800, elapsed: 0 })).toEqual({ accepted: true });
    expect(fake.sent.at(-1)).toEqual([{ kind: 'touch', action: 'down', x: 0.5, y: 0.5 }]);

    await service.stop({ whatsAppSessionId: 'session-a' });
    expect(fake.device.viewportControl).toHaveBeenLastCalledWith(ID, false);
    expect(fake.device.closeViewport).toHaveBeenCalledWith(ID);
  });

  it('keeps WhatsApp Web for an account the device does not hold', async () => {
    const fake = fakeDevice();
    const launch = vi.fn(async () => { throw new Error('browser launched'); });
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, db() as never, { launch } as never, fake.device);
    await expect(service.start({ whatsAppSessionId: 'session-a' })).rejects.toThrow();
    expect(fake.device.openViewport).not.toHaveBeenCalled();
    expect(launch).toHaveBeenCalled();
  });
});
