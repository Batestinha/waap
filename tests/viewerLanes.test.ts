import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VIEWPORT_MESSAGE, type ViewportInput, type ViewportSession } from '../packages/primary-device-protocol/src';
import { OperatorConsoleWhatsAppWebSessionService, type ViewerPrimaryDevice, type WhatsAppWebStatus } from '../src/platform/operatorConsole/whatsappWebSessionService';

/** Three accounts: the device holds a, b and c; d only has WhatsApp Web. */
const ACCOUNTS: Record<string, { number: string; name: string }> = {
  a: { number: '4915110000001', name: 'Bot A' },
  b: { number: '4915110000002', name: 'Bot B' },
  c: { number: '4915110000003', name: 'Bot C' },
  d: { number: '4915110000004', name: 'Bot D' }
};

/** One display, as the sidecar keeps it: a new session replaces the one before. */
function fakeDevice(options: { busy?: boolean } = {}) {
  let current: ViewportSession | null = null;
  let next = 0;
  /** One of the device's own steps holds it; `down`: the sidecar does not answer. */
  let journey = false;
  let down = false;
  const streams = new Map<string, { message: (type: number, payload: Buffer) => void; end: (error?: Error) => void }>();
  const sent: ViewportInput[][] = [];
  const device = {
    viewport: vi.fn(async () => {
      if (down) throw new Error('connect ECONNREFUSED');
      return { available: true, width: 720, height: 1600, input: true, resizable: false, session: current };
    }),
    inventory: vi.fn(async () => ({ slots: ['a', 'b', 'c'].map((key, i) => ({ key: `u0a${i + 1}`, number: ACCOUNTS[key]!.number, state: 'registered' })) })),
    // `busy` alone: a sidecar from before 12-06, which does not say who holds the device.
    hello: vi.fn(async () => (options.busy ? { busy: true } : { busy: journey, holder: journey ? 'journey' : null })),
    openViewport: vi.fn(async () => {
      next += 1;
      current = { id: `6d0f4b1e-3c55-4f6f-9e4e-1a2b3c4d5e${String(next).padStart(2, '0')}`, slot: 'u0a1', state: 'shown', control: false, detail: null };
      return current;
    }),
    viewportControl: vi.fn(async (id: string, control: boolean) => ({ ...current!, id, control })),
    viewportInput: vi.fn(async (_id: string, events: ViewportInput[]) => { sent.push(events); return { accepted: true }; }),
    viewportDisplay: vi.fn(async () => ({ width: 720, height: 1600, density: 320 })),
    closeViewport: vi.fn(async (id: string) => {
      if (current?.id === id) current = null;
      return { id, slot: 'u0a1', state: 'closed' as const, control: false, detail: null };
    }),
    viewportStream: vi.fn((id: string, message: (type: number, payload: Buffer) => void, end: (error?: Error) => void) => {
      streams.set(id, { message, end });
      return () => undefined;
    })
  };
  /** A device step takes the device: the open session goes busy, as the sidecar reports it on the stream. */
  const step = (on: boolean) => {
    journey = on;
    if (!current) return;
    current = { ...current, state: on ? 'busy' : 'shown', control: false };
    streams.get(current.id)?.message(VIEWPORT_MESSAGE.session, Buffer.from(JSON.stringify(current)));
  };
  /** The sidecar stops (a backup stops it): the stream ends and nothing answers. */
  const gone = () => {
    down = true;
    const id = current?.id;
    current = null;
    if (id) streams.get(id)?.end(new Error('socket hang up'));
  };
  return { device: device as unknown as ViewerPrimaryDevice & typeof device, sent, step, gone };
}

/** A local Chromium as puppeteer hands it over, one per launch. */
function fakeChromium() {
  const pages: Array<{ cdp: { send: ReturnType<typeof vi.fn> } }> = [];
  const launch = vi.fn(async () => {
    const cdp = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method?: string) => method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'main-frame' } } } : undefined),
      detach: vi.fn(async () => undefined)
    });
    const page = Object.assign(new EventEmitter(), {
      setViewport: vi.fn(async () => undefined),
      goto: vi.fn(async (): Promise<void> => undefined),
      url: vi.fn(() => 'https://web.whatsapp.com/'),
      createCDPSession: vi.fn(async () => cdp),
      mouse: { move: vi.fn(async () => undefined), down: vi.fn(async () => undefined), up: vi.fn(async () => undefined), click: vi.fn(async () => undefined) }
    });
    const browser = Object.assign(new EventEmitter(), {
      pages: vi.fn(async () => [page]),
      userAgent: vi.fn(async () => 'Chrome/151.0.0.0'),
      version: vi.fn(async () => 'Chrome/151.0.0.0'),
      close: vi.fn(async () => { browser.emit('disconnected'); }),
      defaultBrowserContext: vi.fn(() => ({ overridePermissions: vi.fn(async () => undefined) }))
    });
    pages.push({ cdp });
    return browser;
  });
  return { launch, pages };
}

describe('the native UI of several accounts at once: Primary and Linked device', () => {
  const roots: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function setup(options: { busy?: boolean; unlinked?: string[] } = {}) {
    const root = mkdtempSync(path.join(tmpdir(), 'wabp-viewer-lanes-'));
    roots.push(root);
    for (const key of Object.keys(ACCOUNTS)) mkdirSync(path.join(root, key, 'operator-console-browser', 'Default'), { recursive: true });
    const db = {
      botSetting: { findUnique: vi.fn(async () => null) },
      auditLog: { create: vi.fn(async (args: { data: unknown }) => ({ id: 'audit', ...args.data as object })) },
      whatsAppSession: {
        findUnique: vi.fn(async (args: { where: { id: string } }) => {
          const account = ACCOUNTS[args.where.id];
          if (!account) return null;
          return { localAuthPath: path.join(root, args.where.id), displayName: null,
            account: { id: `account-${args.where.id}`, identityId: null, wid: null, phoneNumber: `+${account.number}`, displayName: account.name } };
        })
      },
      whatsAppAccount: { update: vi.fn(async () => ({})) },
      whatsAppProviderLink: {
        findUnique: vi.fn(async (args: { where: { whatsAppAccountId_providerId: { whatsAppAccountId: string } } }) =>
          options.unlinked?.some(key => args.where.whatsAppAccountId_providerId.whatsAppAccountId === `account-${key}`)
            ? null : { status: 'LINKED', role: 'operator-console-browser' }),
        upsert: vi.fn(async () => ({}))
      }
    };
    const fake = fakeDevice(options);
    const chromium = fakeChromium();
    const service = new OperatorConsoleWhatsAppWebSessionService({} as never, db as never, chromium as never, fake.device);
    type Viewer = Record<string, unknown> & { send: ReturnType<typeof vi.fn> };
    const internals = service as unknown as {
      viewers: Map<string, Viewer>;
      attach(viewer: Viewer, preference: string, displace: boolean): Promise<void>;
      viewerStatus(viewer: Viewer): Promise<WhatsAppWebStatus>;
      detachViewer(viewerId: string): void;
      recheckPlacement(viewer: Viewer): Promise<void>;
    };
    /** An operator opens an account's native UI, as a connected stream does: `auto` takes the recommended place. */
    const connect = async (account: string, login: string, display: 'auto' | 'primary-device' | 'web' = 'auto', viewerId = `${login}-${account}`,
      beforePlacement?: () => Promise<unknown>) => {
      const viewer: Viewer = { owner: login, sessionKey: login, credential: 'c', end: vi.fn(), viewerId, surface: 'page',
        whatsAppSessionId: account, viewport: { width: 900, height: 700 }, visible: true, send: vi.fn(),
        display: null, preference: display, waiting: null };
      internals.viewers.set(viewerId, viewer);
      // What the page does as soon as its stream connects, before the console has placed it.
      await beforePlacement?.();
      await internals.attach(viewer, display, true);
      return internals.viewerStatus(viewer);
    };
    const statusOf = (viewerId: string) => internals.viewerStatus(internals.viewers.get(viewerId)!);
    const leave = (viewerId: string) => internals.detachViewer(viewerId);
    /** What a viewer's stream heartbeat does for a moved or waiting viewer. */
    const heartbeat = (viewerId: string) => internals.recheckPlacement(internals.viewers.get(viewerId)!);
    return { service, db, fake, chromium, connect, statusOf, leave, heartbeat };
  }

  /** Lets the work a leaving viewer starts (closing its window, opening a waiting one) run. */
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 10)); };

  it('opens a second account in Linked device while another operator watches Primary', async () => {
    const { service, fake, chromium, connect, statusOf, leave } = setup();
    expect(await connect('a', 'op1')).toMatchObject({ running: true, display: 'primary-device',
      choices: { primary: { open: true, interact: true, recommended: true }, linkedDevice: { open: false, view: true, recommended: false } } });
    expect(fake.device.openViewport).toHaveBeenCalledWith(ACCOUNTS.a!.number);
    expect(chromium.launch).not.toHaveBeenCalled();

    const b = await connect('b', 'op2');
    expect(b).toMatchObject({ running: true, display: 'web',
      choices: { primary: { view: false, interact: false, recommended: false }, linkedDevice: { open: true, recommended: true } } });
    expect(b.choices?.primary.notice).toBe('Primary shows Bot A for another operator.');
    expect(chromium.launch).toHaveBeenCalledTimes(1);
    expect(fake.device.closeViewport).not.toHaveBeenCalled();
    expect((await service.status({ whatsAppSessionId: 'a' })).windows).toEqual([
      { whatsAppSessionId: 'a', display: 'primary-device', viewerCount: 1 },
      { whatsAppSessionId: 'b', display: 'web', viewerCount: 1 }
    ]);

    // Each operator controls their own window; input reaches only that window.
    await service.setControl({ whatsAppSessionId: 'a', viewerId: 'op1-a', mode: 'interactive' });
    await service.setControl({ whatsAppSessionId: 'b', viewerId: 'op2-b', mode: 'interactive' });
    expect(await service.dispatchInput({ viewerId: 'op1-a', kind: 'touch', type: 'start', x: 360, y: 800, elapsed: 0 })).toEqual({ accepted: true });
    expect(fake.sent).toHaveLength(1);
    await service.dispatchInput({ viewerId: 'op2-b', kind: 'key', type: 'down', key: 'a', code: 'KeyA' });
    expect(chromium.pages[0]!.cdp.send).toHaveBeenCalledWith('Input.dispatchKeyEvent', expect.objectContaining({ key: 'a' }));
    expect(fake.sent).toHaveLength(1);

    // Primary's operator leaves: only that window closes, Primary is recommended again, and the next account gets it.
    leave('op1-a');
    await settle();
    expect(fake.device.closeViewport).toHaveBeenCalledTimes(1);
    expect(await statusOf('op2-b')).toMatchObject({ running: true, choices: { primary: { view: true, recommended: true }, linkedDevice: { recommended: false } } });
    expect(await connect('c', 'op3')).toMatchObject({ running: true, display: 'primary-device' });
    expect(chromium.launch).toHaveBeenCalledTimes(1);
    await service.shutdown();
  });

  it('locks Primary for interacting while another operator acts there, and still lets them watch', async () => {
    const { service, chromium, connect, statusOf } = setup();
    await connect('a', 'op1');
    await service.setControl({ whatsAppSessionId: 'a', viewerId: 'op1-a', mode: 'interactive' });

    // Another operator on the same account: Linked device is recommended for acting, Primary is open to watch.
    const watching = await connect('a', 'op2', 'primary-device');
    expect(watching).toMatchObject({ running: true, display: 'primary-device', controllerViewerId: 'op1-a',
      controlLock: 'Another operator is acting on Primary. You can watch, or open Linked device to act.',
      choices: { primary: { open: true, view: true, interact: false, recommended: false }, linkedDevice: { view: true, interact: true, recommended: true } } });
    await expect(service.setControl({ whatsAppSessionId: 'a', viewerId: 'op2-a', mode: 'interactive' })).rejects.toMatchObject({ statusCode: 409 });
    expect((await statusOf('op1-a')).controllerViewerId).toBe('op1-a');

    // Opening Linked device as well: the account is in both places, each with its own controller.
    expect(await service.switchDisplay({ viewerId: 'op2-a', display: 'web' })).toMatchObject({ running: true, display: 'web' });
    await service.setControl({ whatsAppSessionId: 'a', viewerId: 'op2-a', mode: 'interactive' });
    expect(chromium.launch).toHaveBeenCalledTimes(1);
    expect((await statusOf('op1-a')).windows).toEqual([
      { whatsAppSessionId: 'a', display: 'primary-device', viewerCount: 1 },
      { whatsAppSessionId: 'a', display: 'web', viewerCount: 1 }
    ]);
    expect(await statusOf('op1-a')).toMatchObject({ display: 'primary-device', controllerViewerId: 'op1-a', controlLock: null });
    expect(await statusOf('op2-a')).toMatchObject({ display: 'web', controllerViewerId: 'op2-a', controlLock: null });
    await service.shutdown();
  });

  it('unlocks Primary when its operator gives control back or stops acting for three minutes', async () => {
    const { service, connect, statusOf } = setup();
    await connect('a', 'op1');
    await connect('a', 'op2', 'primary-device');
    await service.setControl({ whatsAppSessionId: 'a', viewerId: 'op1-a', mode: 'interactive' });
    await expect(service.setControl({ whatsAppSessionId: 'a', viewerId: 'op2-a', mode: 'interactive' })).rejects.toMatchObject({ statusCode: 409 });

    await service.setControl({ whatsAppSessionId: 'a', viewerId: 'op1-a', mode: 'view_only' });
    expect((await statusOf('op2-a')).controlLock).toBeNull();
    await service.setControl({ whatsAppSessionId: 'a', viewerId: 'op2-a', mode: 'interactive' });
    expect((await statusOf('op1-a')).controlLock).toMatch(/acting on Primary/);

    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 3 * 60_000 + 1);
    expect((await statusOf('op1-a')).controlLock).toBeNull();
    await service.setControl({ whatsAppSessionId: 'a', viewerId: 'op1-a', mode: 'interactive' });
    expect((await statusOf('op1-a')).controllerViewerId).toBe('op1-a');
    await service.shutdown();
  });

  it('waits when no window is free, naming the account on Primary, and opens when one closes', async () => {
    const { service, chromium, connect, statusOf, leave } = setup();
    await connect('a', 'op1');
    await connect('b', 'op2');
    const waiting = await connect('c', 'op3');
    expect(waiting).toMatchObject({ running: false, state: 'stopped' });
    expect(waiting.placementNotice).toContain('Primary shows Bot A for another operator.');
    expect(waiting.placementNotice).toContain('Every Linked device window is in use');
    expect(waiting.placementNotice).not.toMatch(/phone/i);

    leave('op2-b');
    await settle();
    expect(await statusOf('op3-c')).toMatchObject({ running: true, display: 'web', placementNotice: null });
    expect(chromium.launch).toHaveBeenCalledTimes(2);
    await service.shutdown();
  });

  it('lets an operator\'s own window give way only when nothing else is free', async () => {
    const { service, fake, connect, statusOf } = setup();
    await connect('a', 'op1');
    await connect('b', 'op2');
    // op1 opens another account: every window is taken, and only op1's own can give way.
    expect(await connect('c', 'op1')).toMatchObject({ running: true, display: 'primary-device' });
    expect(fake.device.closeViewport).toHaveBeenCalledTimes(1);
    expect((await statusOf('op1-a')).placementNotice).toMatch(/gave way/);
    expect((await statusOf('op2-b')).running).toBe(true);
    await service.shutdown();
  });

  it('gives a viewer the Interact it asked for before it had a window, once it gets one', async () => {
    // 12-07: the page asks for control as soon as its stream connects, before the console places it. Interact then did
    // nothing until the operator switched to another mode and back.
    const { service, connect, statusOf } = setup();
    const placed = await connect('a', 'op1', 'auto', 'op1-a', async () => {
      expect(await service.setControl({ whatsAppSessionId: 'a', viewerId: 'op1-a', mode: 'interactive' })).toMatchObject({ controllerViewerId: null });
    });
    expect(placed).toMatchObject({ running: true, display: 'primary-device' });
    expect((await statusOf('op1-a')).controllerViewerId).toBe('op1-a');
    // Asked to watch only: placed, it takes nothing.
    await connect('b', 'op2', 'web', 'op2-b', async () => service.setControl({ whatsAppSessionId: 'b', viewerId: 'op2-b', mode: 'view_only' }));
    expect(await statusOf('op2-b')).toMatchObject({ running: true, display: 'web', controllerViewerId: null });
    await service.shutdown();
  });

  it('moves a window to Linked device on request only when Linked device can take it, keeping control', async () => {
    const { service, fake, connect, statusOf, leave } = setup();
    await connect('a', 'op1');
    await connect('b', 'op2');
    await expect(service.switchDisplay({ viewerId: 'op1-a', display: 'web' })).rejects.toThrow(/Every Linked device window is in use/);
    expect((await statusOf('op1-a')).display).toBe('primary-device');

    leave('op2-b');
    await settle();
    await service.setControl({ whatsAppSessionId: 'a', viewerId: 'op1-a', mode: 'interactive' });
    expect(await service.switchDisplay({ viewerId: 'op1-a', display: 'web' })).toMatchObject({
      running: true, display: 'web', controllerViewerId: 'op1-a', choices: { primary: { recommended: true } }
    });
    // Nobody watches Primary any more, so it closes.
    await settle();
    expect(fake.device.closeViewport).toHaveBeenCalledTimes(1);
    await service.shutdown();
  });

  it('shows an account in Linked device while a device step holds the device', async () => {
    const { service, fake, connect } = setup({ busy: true });
    expect(await connect('a', 'op1')).toMatchObject({ running: true, display: 'web', choices: { linkedDevice: { recommended: true } } });
    expect(fake.device.openViewport).not.toHaveBeenCalled();
    await service.shutdown();
  });

  it('moves Primary viewers to Linked device, control included, while a device step holds the device', async () => {
    const { service, fake, chromium, connect, statusOf, heartbeat } = setup();
    expect(await connect('a', 'op1')).toMatchObject({ running: true, display: 'primary-device' });
    await connect('a', 'op3', 'primary-device');
    await service.setControl({ whatsAppSessionId: 'a', viewerId: 'op1-a', mode: 'interactive' });
    fake.step(true);
    await settle();
    // User 12-06: background jobs kick the operators into WhatsApp Web, and Primary stays unavailable meanwhile.
    expect(await statusOf('op1-a')).toMatchObject({ running: true, display: 'web', controllerViewerId: 'op1-a',
      movedNotice: expect.stringMatching(/background step/),
      choices: { primary: { view: false, interact: false, notice: expect.stringMatching(/background step/) }, linkedDevice: { open: true, recommended: true } } });
    expect(await statusOf('op3-a')).toMatchObject({ running: true, display: 'web', movedNotice: expect.stringMatching(/background step/) });
    expect(chromium.launch).toHaveBeenCalledTimes(1);
    expect(fake.device.closeViewport).toHaveBeenCalledTimes(1);
    const b = await connect('b', 'op2', 'primary-device');
    expect(b).toMatchObject({ running: false, placementNotice: expect.stringMatching(/background step/) });
    expect(fake.device.openViewport).toHaveBeenCalledTimes(1);

    // While the step runs, the heartbeat changes nothing.
    await heartbeat('op1-a');
    expect(await statusOf('op1-a')).toMatchObject({ display: 'web', movedNotice: expect.stringMatching(/background step/) });

    // The step ends. The console does not see it (the Primary window closed), so the viewers' heartbeat asks again:
    // the moved operators stay in Linked device and are offered Primary, and the one who asked for Primary gets it.
    fake.step(false);
    await settle();
    await heartbeat('op1-a');
    expect(await statusOf('op1-a')).toMatchObject({ display: 'web', movedNotice: null, choices: { primary: { view: true, interact: true } } });
    await heartbeat('op2-b');
    await settle();
    expect(await statusOf('op2-b')).toMatchObject({ running: true, display: 'primary-device', placementNotice: null });
    expect(fake.device.openViewport).toHaveBeenCalledTimes(2);
    await service.shutdown();
  });

  it('moves Primary viewers to Linked device, control included, when the primary device goes offline', async () => {
    const { service, fake, connect, statusOf } = setup();
    expect(await connect('a', 'op1')).toMatchObject({ display: 'primary-device' });
    await service.setControl({ whatsAppSessionId: 'a', viewerId: 'op1-a', mode: 'interactive' });
    fake.gone();
    await settle();
    expect(await statusOf('op1-a')).toMatchObject({ running: true, display: 'web', controllerViewerId: 'op1-a', movedNotice: expect.stringMatching(/went offline/),
      choices: { primary: { view: false, notice: expect.stringMatching(/^Primary is unavailable/) } } });
    await service.shutdown();
  });

  it('never lets two windows opening at once both take Primary', async () => {
    const { service, fake, chromium, connect } = setup();
    const [a, b] = await Promise.all([connect('a', 'op1'), connect('b', 'op2')]);
    expect([a.display, b.display].sort()).toEqual(['primary-device', 'web']);
    expect(fake.device.openViewport).toHaveBeenCalledTimes(1);
    expect(chromium.launch).toHaveBeenCalledTimes(1);
    await service.shutdown();
  });

  it('does not offer Linked device for a device account whose workspace is not linked', async () => {
    const { service, chromium, connect } = setup({ unlinked: ['b'] });
    await connect('a', 'op1');
    const b = await connect('b', 'op2');
    expect(b).toMatchObject({ running: false, choices: { linkedDevice: { view: false, notice: expect.stringMatching(/not linked/) } } });
    expect(b.placementNotice).toMatch(/not linked/);
    expect(chromium.launch).not.toHaveBeenCalled();
    await service.shutdown();
  });

  it('keeps Linked device for an account the device does not hold', async () => {
    const { service, fake, connect } = setup();
    expect(await connect('d', 'op1')).toMatchObject({ running: true, display: 'web',
      choices: { primary: { view: false, notice: expect.stringMatching(/^Primary is unavailable/) }, linkedDevice: { recommended: true } } });
    expect(fake.device.openViewport).not.toHaveBeenCalled();
    await service.shutdown();
  });
});
