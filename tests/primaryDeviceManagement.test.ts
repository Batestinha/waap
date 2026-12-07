import { describe, expect, it } from 'vitest';
import { PrimaryDeviceManagementService } from '../src/platform/operatorConsole/primaryDeviceManagement';
import { OnboardingError, type OnboardingView, type WorkspaceLinkView } from '../src/platform/operatorConsole/primaryDeviceOnboarding';
import { RELINK_STATE_KEY } from '../src/platform/operatorConsole/primaryDeviceRelinkSupervisor';

const MAG = '351910000001';
const TB1 = '351910000002';
const OTHER = '351910000009';
const NOW = Date.parse('2026-12-07T01:00:00Z');

type SlotInput = { key: string; androidUser: number; app: 'whatsapp' | 'business'; index: 1 | 2; number: string | null; state: string; profileName?: string | null };

function slot(input: SlotInput) {
  return { profileName: null, checkedAt: '2026-12-07T00:30:00Z', ...input };
}

function fake(options: {
  slots?: SlotInput[];
  holder?: 'journey' | 'viewport-show' | 'viewport-control' | null;
  busy?: boolean;
  viewportSlot?: string;
  viewportControl?: boolean;
  running?: OnboardingView | null;
  workspaceLink?: WorkspaceLinkView | null;
  relinkState?: unknown;
  helloFails?: boolean;
  reachable?: boolean;
} = {}) {
  const calls: string[] = [];
  let verify: { resolve: () => void; reject: (error: Error) => void } | undefined;
  let linked: { resolve: (devices: Array<{ name: string; status: string }>) => void } | undefined;
  const slots = (options.slots ?? [
    { key: 'u0a1', androidUser: 0, app: 'whatsapp', index: 1, number: TB1, state: 'registered', profileName: 'Test Bot 1' },
    { key: 'u0a2', androidUser: 0, app: 'whatsapp', index: 2, number: null, state: 'free' },
    { key: 'u0b1', androidUser: 0, app: 'business', index: 1, number: MAG, state: 'registered' },
    { key: 'u0b2', androidUser: 0, app: 'business', index: 2, number: null, state: 'free' },
    { key: 'u10a1', androidUser: 10, app: 'whatsapp', index: 1, number: OTHER, state: 'logged-out' },
    { key: 'u10a2', androidUser: 10, app: 'whatsapp', index: 2, number: null, state: 'free' }
  ]).map(slot);
  const service = new PrimaryDeviceManagementService({
    db: {
      whatsAppAccount: {
        findMany: async () => [
          // As on live: the binding's name is the number it was created with; the account has the real name.
          { id: 'account-mag', displayName: 'MAG', phoneNumber: MAG, runtimeBinding: { whatsAppSessionId: 'session-mag', displayName: MAG }, sessions: [{ id: 'session-mag-old' }] },
          { id: 'account-tb1', displayName: null, phoneNumber: `+${TB1}`, runtimeBinding: null, sessions: [{ id: 'session-tb1' }] }
        ]
      },
      whatsAppSession: {
        findUnique: async (query: { where: { id: string } }) => ({
          'session-mag': { account: { phoneNumber: MAG }, runtimeBindings: [] },
          'session-tb1': { account: null, runtimeBindings: [{ account: { phoneNumber: TB1 } }] },
          'session-none': { account: null, runtimeBindings: [] }
        } as Record<string, unknown>)[query.where.id] ?? null
      },
      runtimeBinding: {},
      botSetting: {
        findUnique: async (query: { where: { key: string } }) => (query.where.key === RELINK_STATE_KEY && options.relinkState ? { valueJson: options.relinkState } : null)
      }
    } as never,
    device: {
      hello: async () => {
        if (options.helloFails) throw new Error(`connect ENOENT /run/socket for ${MAG}`);
        return {
          protocols: [1], revision: 'fd0653f0', busy: options.busy ?? false, ...(options.holder !== undefined ? { holder: options.holder } : {}),
          device: { reachable: options.reachable ?? true, booted: true, androidUsers: [{ id: 0, running: true }, { id: 10, running: true }], whatsappVersion: '2.26.47', businessVersion: '2.26.48' }
        };
      },
      inventory: async () => ({ slots }) as never,
      verifyInventory: () => {
        calls.push('verify');
        return new Promise((resolve, reject) => { verify = { resolve: () => resolve({ slots } as never), reject }; });
      },
      linkedDevices: (number: string) => {
        calls.push(`linked devices of ${number === MAG ? 'MAG' : number}`);
        return new Promise((resolve) => { linked = { resolve: (devices) => resolve({ number, devices }) }; });
      },
      viewport: async () => (options.viewportSlot
        ? { available: true, width: 720, height: 1600, input: true, resizable: true,
          session: { id: '00000000-0000-4000-8000-000000000001', slot: options.viewportSlot, state: 'shown', control: options.viewportControl ?? false, detail: null } }
        : { available: true, width: 720, height: 1600, input: true, resizable: false, session: null })
    } as never,
    onboarding: {
      running: () => options.running ?? null,
      latestFor: (number: string) => (options.running && number === TB1 ? options.running : null),
      recent: () => (options.running ? [options.running] : []),
      workspaceLinking: () => options.workspaceLink ?? null
    },
    log: (line) => calls.push(`log ${line}`),
    now: () => NOW
  });
  return { service, calls, finishVerify: () => verify?.resolve(), failVerify: (message: string) => verify?.reject(new Error(message)), finishLinked: (devices: Array<{ name: string; status: string }>) => linked?.resolve(devices) };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('primary device management', () => {
  it('shows each slot with the console account it holds, the room left and the app versions', async () => {
    const { service } = fake();
    const status = await service.status();
    expect(status.available).toBe(true);
    expect(status.problem).toBeUndefined();
    expect(status.device?.apps).toEqual([
      { app: 'whatsapp', name: 'WhatsApp', version: '2.26.47' },
      { app: 'business', name: 'WhatsApp Business', version: '2.26.48' }
    ]);
    expect(status.slots.map((s) => [s.key, s.account?.displayName ?? null, s.account?.whatsAppSessionId ?? null, s.takesAccount])).toEqual([
      // An account without a name of its own shows its number.
      ['u0a1', `+${TB1}`, 'session-tb1', false],
      ['u0a2', null, null, true],
      ['u0b1', 'MAG', 'session-mag', false],
      ['u0b2', null, null, true],
      ['u10a1', null, null, false],
      ['u10a2', null, null, false]
    ]);
    // A free second place takes an account only beside a registered first one.
    expect(status.slots.find((s) => s.key === 'u10a1')?.phoneNumber).toBe(`+${OTHER}`);
    expect(status.capacity).toEqual([
      { app: 'whatsapp', name: 'WhatsApp', free: 2, used: 1, total: 4 },
      { app: 'business', name: 'WhatsApp Business', free: 1, used: 1, total: 2 }
    ]);
    expect(status.activity).toEqual({ kind: 'idle', text: 'Idle' });
    expect(status.viewport).toEqual({ available: true, input: true, resizable: false, width: 720, height: 1600 });
  });

  it('says what holds the device: a step, an operator on Primary, a job, or nothing reachable', async () => {
    expect((await fake({ holder: 'journey' }).service.status()).activity.text).toBe('Running a background step (linking, a check or a backup)');
    // Sidecars before the holder field only say busy.
    expect((await fake({ busy: true }).service.status()).activity.kind).toBe('step');
    const operator = await fake({ holder: 'viewport-control', viewportSlot: 'u0b1', viewportControl: true }).service.status();
    expect(operator.activity).toMatchObject({ kind: 'operator', text: 'An operator is using MAG on Primary', account: { whatsAppSessionId: 'session-mag' } });
    expect((await fake({ holder: 'viewport-show', viewportSlot: 'u0a1' }).service.status()).activity.text).toBe(`Showing +${TB1} on Primary`);
    const job = { id: 'j', state: 'linking', displayName: 'Test Bot 1', phoneNumber: `+${TB1}`, providers: [], startedAt: '', updatedAt: '', moveTo: 'business' } as OnboardingView;
    expect((await fake({ running: job, holder: 'journey' }).service.status()).activity.text).toBe('Moving Test Bot 1 to WhatsApp Business');
    expect((await fake({ reachable: false }).service.status()).activity.kind).toBe('offline');
    const down = await fake({ helloFails: true }).service.status();
    expect(down.activity.kind).toBe('offline');
    expect(down.problem).toContain('did not answer');
    expect(down.problem).not.toContain(MAG);
  });

  it('checks the device in the background, once at a time, and never while a job holds it', async () => {
    const f = fake();
    expect(f.service.startCheck()).toMatchObject({ state: 'checking' });
    expect(f.service.startCheck()).toMatchObject({ state: 'checking' });
    expect(f.calls.filter((c) => c === 'verify')).toHaveLength(1);
    expect((await f.service.status()).activity.text).toBe('Checking which accounts it holds');
    await expect(f.service.startLinkedDevices('session-mag')).rejects.toThrow('checking its accounts');
    f.finishVerify();
    await tick();
    expect((await f.service.status()).check).toMatchObject({ state: 'done', finishedAt: new Date(NOW).toISOString() });

    const failing = fake();
    failing.service.startCheck();
    failing.failVerify(`WhatsApp showed ${MAG}`);
    await tick();
    const check = (await failing.service.status()).check;
    expect(check?.state).toBe('failed');
    expect(check?.error).not.toContain(MAG);

    const job = { id: 'j', state: 'registering', displayName: 'GIZ', phoneNumber: '+1', providers: [], startedAt: '', updatedAt: '' } as OnboardingView;
    expect(() => fake({ running: job }).service.startCheck()).toThrow(OnboardingError);
    expect(() => fake({ workspaceLink: { whatsAppSessionId: 's', state: 'linking', startedAt: '', updatedAt: '' } }).service.startCheck()).toThrow('linking a WhatsApp Web workspace');
  });

  it('describes one account: its place, where it could move, and its automatic relinks', async () => {
    const attempt = new Date(NOW - 10 * 60_000).toISOString();
    const f = fake({ relinkState: { version: 1, pendingRestarts: [], providers: {
      'session-mag|baileys': { attempts: [attempt], streak: 2, lastResult: 'failed: blocked' },
      'session-mag|whatsmeow': { attempts: [new Date(NOW - 2 * 86_400_000).toISOString()], streak: 0 },
      'session-tb1|baileys': { attempts: [attempt], streak: 0 }
    } } });
    const mag = await f.service.account('session-mag');
    expect(mag).toMatchObject({ available: true, app: 'business', moveTo: ['whatsapp'], slot: { key: 'u0b1', androidUser: 0, account: { displayName: 'MAG' } } });
    // whatsmeow's only attempt is older than a day and its streak ended: nothing to show.
    expect(mag.relinks).toEqual([{
      providerId: 'baileys', attempts: 1, limit: 6, streak: 2, lastResult: 'failed: blocked', lastAttemptAt: attempt,
      waiting: 'backoff', nextAt: new Date(Date.parse(attempt) + 30 * 60_000).toISOString()
    }]);
    // The bot's session (through its runtime binding) finds the account too.
    expect(await f.service.account('session-tb1')).toMatchObject({ app: 'whatsapp', moveTo: ['business'], slot: { key: 'u0a1' } });
    expect(await f.service.account('session-none')).toMatchObject({ slot: null, app: null, moveTo: [] });
  });

  it('names a logged-out place but offers no move, and says when another account holds the device', async () => {
    const lost = fake({ slots: [{ key: 'u0a1', androidUser: 0, app: 'whatsapp', index: 1, number: MAG, state: 'logged-out' }, { key: 'u0b1', androidUser: 0, app: 'business', index: 1, number: null, state: 'free' }] });
    expect(await lost.service.account('session-mag')).toMatchObject({ slot: { state: 'logged-out' }, app: null, moveTo: [] });
    const job = { id: 'j', state: 'linking', displayName: 'Test Bot 1', phoneNumber: `+${TB1}`, providers: [], startedAt: '', updatedAt: '' } as OnboardingView;
    const busy = fake({ running: job });
    expect((await busy.service.account('session-mag')).busyWith).toBe('The primary device is connecting Test Bot 1.');
    expect((await busy.service.account('session-tb1')).busyWith).toBeUndefined();
    expect((await busy.service.account('session-tb1')).job?.id).toBe('j');
  });

  it('lists an account\'s linked devices in the background', async () => {
    const f = fake();
    expect(await f.service.startLinkedDevices('session-mag')).toMatchObject({ state: 'checking', devices: [] });
    expect(await f.service.startLinkedDevices('session-mag')).toMatchObject({ state: 'checking' });
    expect(f.calls.filter((c) => c.startsWith('linked devices'))).toEqual(['linked devices of MAG']);
    expect((await f.service.status()).activity.text).toBe('Listing the linked devices of MAG');
    expect(() => f.service.startCheck()).toThrow('linked devices');
    f.finishLinked([{ name: 'Bot platform', status: 'Active now' }]);
    await tick();
    expect((await f.service.account('session-mag')).linkedDevices).toMatchObject({ state: 'done', devices: [{ name: 'Bot platform', status: 'Active now' }] });
    await expect(f.service.startLinkedDevices('session-none')).rejects.toThrow('no number');
  });
});
