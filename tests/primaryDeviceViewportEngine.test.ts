import { displayAtDensity } from '../packages/primary-device/src/viewport';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VIEWPORT_MESSAGE, type ViewportDisplayRequest, type ViewportInput, type ViewportSession } from '../packages/primary-device-protocol/src';
import { PrimaryDeviceRequestError } from '../src/platform/primaryDevice/client';
import type { EngineHost } from '../src/platform/operatorConsole/whatsappWebEngine';
import { deviceDisplayFor, deviceKeyChord, evdevCode, PrimaryDeviceViewportEngine, type PrimaryDeviceViewportClient } from '../src/platform/operatorConsole/primaryDeviceViewportEngine';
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
function fakeDevice(resizable?: boolean, density?: number) {
  let session: ViewportSession = { id: ID, slot: 'u0a1', state: 'shown', control: false, detail: null };
  const sent: ViewportInput[][] = [];
  const displays: ViewportDisplayRequest[] = [];
  let receive: ((type: number, payload: Buffer) => void) | null = null;
  let ended: ((error: Error | null) => void) | null = null;
  const device = {
    viewport: vi.fn(async () => ({ available: true, width: 720, height: 1600, input: true, resizable: resizable === true, density, session: null })),
    inventory: vi.fn(async () => ({ slots: [] })),
    openViewport: vi.fn(async () => session),
    viewportControl: vi.fn(async (_id: string, control: boolean) => { session = { ...session, control }; return session; }),
    viewportInput: vi.fn(async (_id: string, events: ViewportInput[]) => { sent.push(events); return { accepted: true }; }),
    viewportDisplay: vi.fn(async (_id: string, display: ViewportDisplayRequest) => { displays.push(display); return session; }),
    closeViewport: vi.fn(async () => ({ ...session, state: 'closed' as const })),
    viewportStream: vi.fn((_id: string, r: (type: number, payload: Buffer) => void, e: (error: Error | null) => void) => {
      receive = r;
      ended = e;
      return () => { receive = null; };
    })
  } satisfies PrimaryDeviceViewportClient;
  return {
    device, sent, displays,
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

  it('waits for Android to prove the account before taking requested control', async () => {
    const fake = fakeDevice();
    fake.state({ state: 'showing' });
    const host = fakeHost(() => 'viewer-a');
    const engine = new PrimaryDeviceViewportEngine(fake.device, '491511234567', host);
    await engine.control(1);
    await engine.open({});
    expect(fake.device.viewportControl).not.toHaveBeenCalled();
    fake.state({ state: 'busy' });
    fake.state({ state: 'shown' });
    fake.state({ state: 'shown' });
    await vi.waitFor(() => expect(engine.status().deviceControl).toBe(true));
    expect(fake.device.viewportControl).toHaveBeenCalledExactlyOnceWith(ID, true);
    expect(host.error).not.toHaveBeenCalled();
    expect(fake.sent).toHaveLength(0);
  });

  it('cancels a pending Interact request when the viewer returns to view only', async () => {
    const fake = fakeDevice();
    let controller: string | null = 'viewer-a';
    const engine = new PrimaryDeviceViewportEngine(fake.device, '491511234567', fakeHost(() => controller));
    await engine.open({});
    fake.state({ state: 'showing' });
    await engine.control(1);
    controller = null;
    await engine.control(2);
    fake.state({ state: 'shown' });
    await new Promise(resolve => setImmediate(resolve));
    expect(fake.device.viewportControl).not.toHaveBeenCalled();
    expect(engine.status().deviceControl).toBe(false);
  });

  it('handles a recheck that started before its stream notification arrived', async () => {
    const fake = fakeDevice();
    const host = fakeHost(() => 'viewer-a');
    const engine = new PrimaryDeviceViewportEngine(fake.device, '491511234567', host);
    await engine.open({});
    fake.device.viewportControl.mockRejectedValueOnce(new PrimaryDeviceRequestError(409, 'not-shown', 'still checking'));
    await engine.control(1);
    expect(host.error).not.toHaveBeenCalled();
    fake.state({ state: 'showing' });
    fake.state({ state: 'shown' });
    await vi.waitFor(() => expect(engine.status().deviceControl).toBe(true));
    expect(fake.device.viewportControl).toHaveBeenCalledTimes(2);
    fake.state({ control: false, state: 'showing' });
    fake.state({ state: 'shown' });
    await new Promise(resolve => setImmediate(resolve));
    expect(fake.device.viewportControl).toHaveBeenCalledTimes(2);
  });

  it('also resumes if Android finished its recheck before the control rejection arrived', async () => {
    const fake = fakeDevice();
    const host = fakeHost(() => 'viewer-a');
    const engine = new PrimaryDeviceViewportEngine(fake.device, '491511234567', host);
    await engine.open({});
    fake.device.viewportControl.mockImplementationOnce(async () => {
      fake.state({ state: 'showing' });
      fake.state({ state: 'shown' });
      throw new PrimaryDeviceRequestError(409, 'not-shown', 'still checking');
    });
    await engine.control(1);
    await vi.waitFor(() => expect(engine.status().deviceControl).toBe(true));
    expect(fake.device.viewportControl).toHaveBeenCalledTimes(2);
    expect(host.error).not.toHaveBeenCalled();
  });

  it('keeps genuine pinning failures visible and does not retry them automatically', async () => {
    const fake = fakeDevice();
    const host = fakeHost(() => 'viewer-a');
    const engine = new PrimaryDeviceViewportEngine(fake.device, '491511234567', host);
    await engine.open({});
    fake.device.viewportControl.mockRejectedValueOnce(new PrimaryDeviceRequestError(409, 'not-locked', 'pin failed'));
    await engine.control(1);
    expect(host.error).toHaveBeenCalledWith('pin failed');
    fake.state({ state: 'shown' });
    await new Promise(resolve => setImmediate(resolve));
    expect(fake.device.viewportControl).toHaveBeenCalledTimes(1);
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
    expect(fake.sent).toEqual([[{ kind: 'key', code: 28, pressed: true }, { kind: 'key', code: 28, pressed: false }]]);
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
      [{ kind: 'key', code: 28, pressed: true }, { kind: 'key', code: 28, pressed: false }],
      [{ kind: 'text', text: 'olá' }],
      [{ kind: 'key', code: 158, pressed: true }, { kind: 'key', code: 158, pressed: false }]
    ]);
    expect(evdevCode('KeyA')).toBe(30);
    expect(evdevCode('MetaLeft')).toBeNull();
    await expect(engine.action(1, 'viewer-a', { action: 'tree' })).rejects.toThrow(/not available on the primary device/);
  });

  it('sends a key as a chord inside its modifiers; characters come as text, so nothing stays held', () => {
    const down = (code: string, key: string, modifiers = 0) => deviceKeyChord({ type: 'down', code, key, modifiers });
    const press = (...codes: number[]) => [
      ...codes.map((code) => ({ kind: 'key', code, pressed: true })),
      ...[...codes].reverse().map((code) => ({ kind: 'key', code, pressed: false }))
    ];
    // Modifier and lock keys alone, key-ups and keys that type a character do nothing (the text follows as insertText).
    for (const [code, key] of [['ShiftLeft', 'Shift'], ['ControlRight', 'Control'], ['AltRight', 'AltGraph'], ['CapsLock', 'CapsLock'], ['MetaLeft', 'Meta']]) {
      expect(down(code!, key!)).toEqual([]);
    }
    expect(deviceKeyChord({ type: 'up', code: 'Enter', key: 'Enter' })).toEqual([]);
    expect(down('KeyA', 'a')).toEqual([]);
    expect(down('KeyA', 'A', 8)).toEqual([]);
    // A dead key and AltGr (Ctrl+Alt) or Option making a character: the character comes as text.
    expect(down('BracketLeft', 'Dead')).toEqual([]);
    expect(down('KeyQ', '@', 1 | 2)).toEqual([]);
    expect(down('Digit2', '™', 1)).toEqual([]);
    // Shortcuts by the letter the key shows (AZERTY's A sits where QWERTY has Q); Cmd is Ctrl.
    expect(down('KeyA', 'a', 2)).toEqual(press(29, 30));
    expect(down('KeyQ', 'a', 4)).toEqual(press(29, 30));
    expect(down('KeyZ', 'Z', 4 | 8)).toEqual(press(29, 42, 44));
    // Copy and paste are the browser's (the operator's clipboard), not Android's.
    expect(down('KeyC', 'c', 2)).toEqual([]);
    expect(down('KeyV', 'v', 4)).toEqual([]);
    // Editing keys: Shift selects; Alt (Option) or Ctrl is a word and Cmd a line, as Android takes Ctrl and Alt.
    expect(down('Enter', 'Enter')).toEqual(press(28));
    expect(down('ArrowLeft', 'ArrowLeft', 8)).toEqual(press(42, 105));
    expect(down('Backspace', 'Backspace', 1)).toEqual(press(29, 14));
    expect(down('ArrowRight', 'ArrowRight', 4 | 8)).toEqual(press(56, 42, 106));
    expect(down('Enter', 'Enter', 8)).toEqual(press(42, 28));
    expect(down('Tab', 'Tab', 8)).toEqual(press(42, 15));
    // The keypad: digits come as text with Num Lock, and without it the keys move the cursor.
    expect(down('Numpad7', '7')).toEqual([]);
    expect(down('Numpad7', 'Home', 8)).toEqual(press(42, 102));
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

  it('discards late frames from a failed Android display', async () => {
    const fake = fakeDevice();
    const host = fakeHost(() => 'viewer-a');
    const engine = new PrimaryDeviceViewportEngine(fake.device, '491511234567', host);
    await engine.open({});
    fake.push(VIEWPORT_MESSAGE.frame, frame(1));
    fake.state({ state: 'failed', control: false, detail: null });
    fake.push(VIEWPORT_MESSAGE.frame, frame(2));
    expect(engine.isOpen).toBe(false);
    expect(host.error).toHaveBeenCalledWith('The primary device display stopped.');
    expect(host.surfaceChanged).toHaveBeenCalledOnce();
    expect(host.frame).toHaveBeenCalledOnce();
    await engine.close();
  });
});

describe('the device display follows the viewers\' box', () => {
  it('uses the Android density for full desktop and phone layouts', async () => {
    const fake = fakeDevice(true, 240);
    const engine = new PrimaryDeviceViewportEngine(fake.device, '491511234567', fakeHost(() => null));
    await engine.open({ width: 1522, height: 830 });
    expect(fake.device.viewport).toHaveBeenCalledWith(true);
    const desktop = displayAtDensity(fake.displays[0]!, 240);
    expect(desktop.width / desktop.height).toBeCloseTo(1522 / 830, 2);
    expect(desktop.height / 1.5 - 88).toBeGreaterThanOrEqual(600);
    expect(desktop.width * desktop.height).toBeLessThanOrEqual(2_304_000);

    await engine.setViewport({ width: 390, height: 844 });
    await vi.waitFor(() => expect(fake.displays).toHaveLength(2), { timeout: 2_000 });
    const phone = displayAtDensity(fake.displays[1]!, 240);
    expect(phone.width / phone.height).toBeCloseTo(390 / 844, 2);
    expect(phone.width / 1.5).toBeLessThan(600);
    await engine.close();
  });

  it('lays out one dp per CSS pixel, with twice the pixels in a phone-sized box, within the pixel budget', () => {
    expect(deviceDisplayFor({ width: 390, height: 844 })).toEqual({ width: 780, height: 1688, density: 320 });
    expect(deviceDisplayFor({ width: 761, height: 900 })).toEqual({ width: 760, height: 900, density: 160 });
    expect(deviceDisplayFor({ width: 1281, height: 801 })).toMatchObject({ width: 1280, density: 160 });
    expect(deviceDisplayFor({ width: 700, height: 1000, layout: 'desktop' }).width).toBe(700);
    for (const [width, height] of [[1280, 800], [1920, 1047], [2560, 1440], [3840, 2160], [982, 590]] as const) {
      const request = deviceDisplayFor({ width, height });
      const applied = displayAtDensity(request, 320);
      expect(applied.height / 2 - 80).toBeGreaterThanOrEqual(600);
      expect(applied.width / 2).toBeGreaterThan(800);
      expect(applied.width * applied.height).toBeLessThanOrEqual(2_304_000);
      expect(applied.width / applied.height).toBeCloseTo(request.width / request.height, 2);
    }
    for (const width of [320, 390, 600, 760]) {
      const applied = displayAtDensity(deviceDisplayFor({ width, height: 800 }), 320);
      expect(applied.width / 2).toBeLessThan(600);
    }
    expect(deviceDisplayFor({ width: 100, height: 100 })).toEqual({ width: 320, height: 320, density: 320 });
  });

  it('sends the box as it opens and the size a resize settles on; points wait for a frame of the new size', async () => {
    const fake = fakeDevice(true);
    const host = fakeHost(() => 'viewer-a');
    const engine = new PrimaryDeviceViewportEngine(fake.device, '491511234567', host);
    await engine.control(1);
    await engine.open({ width: 390, height: 844 });
    expect(fake.displays).toEqual([{ width: 780, height: 1688, density: 320 }]);
    // The size went before the stream: the sidecar fits as frames start.
    expect(fake.device.viewportDisplay.mock.invocationCallOrder[0]).toBeLessThan(fake.device.viewportStream.mock.invocationCallOrder[0]!);

    // A frame of the old size still shows: a tap now would land elsewhere on the resized display.
    fake.push(VIEWPORT_MESSAGE.frame, frame(1));
    expect(await engine.input(1, { kind: 'touch', type: 'start', x: 360, y: 800 })).toEqual({ accepted: true });
    expect(fake.sent).toEqual([]);
    expect(await engine.input(1, { kind: 'key', type: 'down', key: 'Enter', code: 'Enter' })).toEqual({ accepted: true });
    expect(fake.sent).toEqual([[{ kind: 'key', code: 28, pressed: true }, { kind: 'key', code: 28, pressed: false }]]);
    fake.push(VIEWPORT_MESSAGE.frame, frame(2, 780, 1688));
    expect(await engine.input(1, { kind: 'touch', type: 'start', x: 390, y: 422 })).toEqual({ accepted: true });
    expect(fake.sent.at(-1)).toEqual([{ kind: 'touch', action: 'down', x: 0.5, y: 0.25 }]);

    // A sidecar that keeps Android's density applies another size than asked (the same size in dp):
    // the first frame of a new size frees the points all the same.
    await engine.setViewport({ width: 600, height: 844 });
    await vi.waitFor(() => expect(fake.displays).toHaveLength(2), { timeout: 2_000 });
    const before = fake.sent.length;
    expect(await engine.input(1, { kind: 'touch', type: 'start', x: 300, y: 422 })).toEqual({ accepted: true });
    expect(fake.sent).toHaveLength(before);
    fake.push(VIEWPORT_MESSAGE.frame, frame(3, 676, 950));
    // Points are in the frame's pixels: the middle of the 676x950 frame, not of the asked 600x844.
    expect(await engine.input(1, { kind: 'touch', type: 'start', x: 338, y: 475 })).toEqual({ accepted: true });
    expect(fake.sent.at(-1)).toEqual([{ kind: 'touch', action: 'down', x: 0.5, y: 0.5 }]);

    // A window being dragged: only the size it settles on goes, once.
    await engine.setViewport({ width: 1000, height: 800 });
    await engine.setViewport({ width: 1200, height: 800 });
    await engine.setViewport({ width: 1280, height: 800 });
    await engine.setViewport({ width: 1280, height: 801 });
    expect(fake.displays).toHaveLength(2);
    await vi.waitFor(() => expect(fake.displays).toHaveLength(3), { timeout: 2_000 });
    expect(fake.displays[2]).toEqual(deviceDisplayFor({ width: 1280, height: 800 }));
    await engine.setViewport({ width: 1280, height: 800 });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(fake.displays).toHaveLength(3);
    expect(host.error).not.toHaveBeenCalled();
    await engine.close();
  });

  it('leaves a display the host cannot resize as it is', async () => {
    const fixed = fakeDevice(false);
    const engine = new PrimaryDeviceViewportEngine(fixed.device, '491511234567', fakeHost(() => 'viewer-a'));
    await engine.open({ width: 390, height: 844 });
    await engine.setViewport({ width: 1280, height: 800 });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(fixed.device.viewportDisplay).not.toHaveBeenCalled();
    await engine.close();

    // The bridge lost its resizable backend after the status was read: the sidecar's refusal says so, quietly.
    const refusing = fakeDevice(true);
    refusing.device.viewportDisplay.mockRejectedValue(new PrimaryDeviceRequestError(409, 'fixed-size', 'The primary device display has a fixed size on this host.'));
    const host = fakeHost(() => 'viewer-a');
    const second = new PrimaryDeviceViewportEngine(refusing.device, '491511234567', host);
    await second.open({ width: 390, height: 844 });
    await second.setViewport({ width: 1280, height: 800 });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(refusing.device.viewportDisplay).toHaveBeenCalledTimes(1);
    expect(host.error).not.toHaveBeenCalled();
    await second.close();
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

  it('closes a browser that failed during startup and allows Web to reopen', async () => {
    const fake = fakeDevice();
    const browsers = [1, 2].map(() => ({
      on: vi.fn(), pages: vi.fn(async () => [{ on: vi.fn() }]), close: vi.fn(async () => undefined),
      userAgent: vi.fn(async () => { throw new Error('Chromium startup timed out'); })
    }));
    const launch = vi.fn().mockResolvedValueOnce(browsers[0]).mockResolvedValueOnce(browsers[1]);
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, db() as never, { launch } as never, fake.device);
    const request = { whatsAppSessionId: 'session-a', display: 'web' };
    await expect(service.start(request)).rejects.toThrow('Chromium startup timed out');
    expect(await service.status(request)).toMatchObject({ state: 'failed', running: false, lastError: 'Chromium startup timed out' });
    expect(browsers[0]?.close).toHaveBeenCalledOnce();
    await expect(service.start(request)).rejects.toThrow('Chromium startup timed out');
    expect(launch).toHaveBeenCalledTimes(2);
    expect(browsers[1]?.close).toHaveBeenCalledOnce();
    await service.shutdown();
  });

  it('keeps the Android display at the last controller size while spectators remain', async () => {
    const fake = fakeDevice(true, 240);
    fake.device.inventory.mockResolvedValue({ slots: [{ number: '491511234567', state: 'registered' }] } as never);
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, db() as never, { launch: vi.fn() } as never, fake.device);
    const requests: EventEmitter[] = [];
    async function watch(viewerId: string, width: number, height: number) {
      const raw = new EventEmitter();
      requests.push(raw);
      const reply = Object.assign(new EventEmitter(), { writeHead: vi.fn(), write: vi.fn().mockReturnValue(true) });
      await service.stream({ raw, query: { viewerId, whatsAppSessionId: 'session-a', display: 'primary-device', width, height } } as never,
        { raw: reply, hijack: vi.fn() } as never, 'operator', 'sign-in');
      await vi.waitFor(() => expect(reply.write.mock.calls.some(([line]) => line.startsWith('event: status') && line.includes('"state":"running"'))).toBe(true));
    }
    try {
      await watch('viewer-main', 820, 700);
      await service.setControl({ whatsAppSessionId: 'session-a', viewerId: 'viewer-main', mode: 'interactive' });
      await watch('viewer-spectator', 1200, 900);
      expect(fake.displays).toEqual([deviceDisplayFor({ width: 820, height: 700 }, 240)]);
      await service.setControl({ whatsAppSessionId: 'session-a', viewerId: 'viewer-main', mode: 'view_only' });
      await new Promise(resolve => setTimeout(resolve, 600));
      await service.setControl({ whatsAppSessionId: 'session-a', viewerId: 'viewer-main', mode: 'interactive' });
      expect(fake.displays).toEqual([deviceDisplayFor({ width: 820, height: 700 }, 240)]);
    } finally {
      for (const raw of requests) raw.emit('close');
      await service.shutdown();
    }
  });
});
