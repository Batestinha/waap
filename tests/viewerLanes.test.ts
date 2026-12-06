import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ViewportInput, ViewportSession } from '../packages/primary-device-protocol/src';
import { OperatorConsoleWhatsAppWebSessionService, type ViewerPrimaryDevice } from '../src/platform/operatorConsole/whatsappWebSessionService';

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
  const sent: ViewportInput[][] = [];
  const device = {
    viewport: vi.fn(async () => ({ available: true, width: 720, height: 1600, input: true, session: current })),
    inventory: vi.fn(async () => ({ slots: ['a', 'b', 'c'].map((key, i) => ({ key: `u0a${i + 1}`, number: ACCOUNTS[key]!.number, state: 'registered' })) })),
    hello: vi.fn(async () => ({ busy: options.busy === true })),
    openViewport: vi.fn(async () => {
      next += 1;
      current = { id: `6d0f4b1e-3c55-4f6f-9e4e-1a2b3c4d5e${String(next).padStart(2, '0')}`, slot: 'u0a1', state: 'shown', control: false, detail: null };
      return current;
    }),
    viewportControl: vi.fn(async (id: string, control: boolean) => ({ ...current!, id, control })),
    viewportInput: vi.fn(async (_id: string, events: ViewportInput[]) => { sent.push(events); return { accepted: true }; }),
    closeViewport: vi.fn(async (id: string) => {
      if (current?.id === id) current = null;
      return { id, slot: 'u0a1', state: 'closed' as const, control: false, detail: null };
    }),
    viewportStream: vi.fn(() => () => undefined)
  };
  return { device: device as unknown as ViewerPrimaryDevice & typeof device, sent };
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

describe('native windows of several accounts at once', () => {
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
    const viewers = (service as unknown as { viewers: Map<string, unknown> }).viewers;
    /** An operator's window on an account, as a connected stream registers it. */
    const watch = (viewerId: string, account: string, login: string) => {
      viewers.set(viewerId, { owner: login, sessionKey: login, credential: 'c', end: vi.fn(), viewerId, surface: 'page',
        whatsAppSessionId: account, viewport: { width: 900, height: 700 }, visible: true, send: vi.fn() });
    };
    const leave = (viewerId: string) => (service as unknown as { detachViewer(id: string): void }).detachViewer(viewerId);
    const open = (account: string, login: string, viewerId = `${login}-${account}`) => {
      watch(viewerId, account, login);
      return service.start({ whatsAppSessionId: account }, 'page', { width: 900, height: 700 }, login);
    };
    return { service, db, fake, chromium, watch, leave, open };
  }

  /** Lets the work a leaving viewer starts (closing its window, opening a waiting one) run. */
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 10)); };

  it('opens a second account in WhatsApp Web while another operator watches the device display', async () => {
    const { service, fake, chromium, open, leave } = setup();
    expect(await open('a', 'op1')).toMatchObject({ running: true, display: 'primary-device', alternativeDisplay: 'web' });
    expect(fake.device.openViewport).toHaveBeenCalledWith(ACCOUNTS.a!.number);
    expect(chromium.launch).not.toHaveBeenCalled();

    expect(await open('b', 'op2')).toMatchObject({ running: true, display: 'web', alternativeDisplay: 'primary-device' });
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

    // The display's operator leaves: only that window closes, and the next account gets the display.
    leave('op1-a');
    await settle();
    expect(fake.device.closeViewport).toHaveBeenCalledTimes(1);
    expect((await service.status({ whatsAppSessionId: 'b' })).running).toBe(true);
    expect(await open('c', 'op3')).toMatchObject({ running: true, display: 'primary-device' });
    expect(chromium.launch).toHaveBeenCalledTimes(1);
    await service.shutdown();
  });

  it('waits when no window is free, naming the account on the display, and opens when one closes', async () => {
    const { service, chromium, open, leave } = setup();
    await open('a', 'op1');
    await open('b', 'op2');
    const waiting = await open('c', 'op3');
    expect(waiting).toMatchObject({ running: false, state: 'stopped' });
    expect(waiting.placementNotice).toContain('Bot A');
    expect(waiting.placementNotice).not.toMatch(/phone/i);

    leave('op2-b');
    await settle();
    expect(await service.status({ whatsAppSessionId: 'c' })).toMatchObject({ running: true, display: 'web', placementNotice: null });
    expect(chromium.launch).toHaveBeenCalledTimes(2);
    await service.shutdown();
  });

  it('lets an operator\'s own window give way only when nothing else is free', async () => {
    const { service, fake, open } = setup();
    await open('a', 'op1');
    await open('b', 'op2');
    // op1 opens another account: every window is taken, and only op1's own can give way.
    expect(await open('c', 'op1')).toMatchObject({ running: true, display: 'primary-device' });
    expect(fake.device.closeViewport).toHaveBeenCalledTimes(1);
    expect((await service.status({ whatsAppSessionId: 'a' })).placementNotice).toMatch(/gave way/);
    expect((await service.status({ whatsAppSessionId: 'b' })).running).toBe(true);
    await service.shutdown();
  });

  it('moves a window to WhatsApp Web on request only when Web can take it', async () => {
    const { service, fake, open, leave } = setup();
    await open('a', 'op1');
    await open('b', 'op2');
    await expect(service.switchDisplay({ viewerId: 'op1-a', display: 'web' })).rejects.toThrow(/WhatsApp Web window/);
    expect((await service.status({ whatsAppSessionId: 'a' })).display).toBe('primary-device');

    leave('op2-b');
    await settle();
    await service.setControl({ whatsAppSessionId: 'a', viewerId: 'op1-a', mode: 'interactive' });
    expect(await service.switchDisplay({ viewerId: 'op1-a', display: 'web' })).toMatchObject({
      running: true, display: 'web', alternativeDisplay: 'primary-device', controllerViewerId: 'op1-a'
    });
    expect(fake.device.closeViewport).toHaveBeenCalledTimes(1);
    await service.shutdown();
  });

  it('refuses a switch while another operator controls the window', async () => {
    const { service, open, watch } = setup();
    await open('a', 'op1');
    watch('op2-a', 'a', 'op2');
    await service.setControl({ whatsAppSessionId: 'a', viewerId: 'op2-a', mode: 'interactive' });
    await expect(service.switchDisplay({ viewerId: 'op1-a', display: 'web' })).rejects.toThrow(/controls this window/);
    await service.shutdown();
  });

  it('shows an account in WhatsApp Web while a device step holds the device', async () => {
    const { service, fake, open } = setup({ busy: true });
    expect(await open('a', 'op1')).toMatchObject({ running: true, display: 'web' });
    expect(fake.device.openViewport).not.toHaveBeenCalled();
    await service.shutdown();
  });

  it('never lets two windows opening at once both take the display', async () => {
    const { service, fake, chromium, watch } = setup();
    watch('op1-a', 'a', 'op1');
    watch('op2-b', 'b', 'op2');
    const [a, b] = await Promise.all([
      service.start({ whatsAppSessionId: 'a' }, 'page', {}, 'op1'),
      service.start({ whatsAppSessionId: 'b' }, 'page', {}, 'op2')
    ]);
    expect([a.display, b.display].sort()).toEqual(['primary-device', 'web']);
    expect(fake.device.openViewport).toHaveBeenCalledTimes(1);
    expect(chromium.launch).toHaveBeenCalledTimes(1);
    await service.shutdown();
  });

  it('does not offer WhatsApp Web for a device account whose workspace is not linked', async () => {
    const { service, chromium, open } = setup({ unlinked: ['b'] });
    await open('a', 'op1');
    const b = await open('b', 'op2');
    expect(b).toMatchObject({ running: false });
    expect(b.placementNotice).toMatch(/not linked/);
    expect(chromium.launch).not.toHaveBeenCalled();
    await service.shutdown();
  });

  it('keeps WhatsApp Web for an account the device does not hold', async () => {
    const { service, fake, open } = setup();
    expect(await open('d', 'op1')).toMatchObject({ running: true, display: 'web', alternativeDisplay: null });
    expect(fake.device.openViewport).not.toHaveBeenCalled();
    await service.shutdown();
  });
});
