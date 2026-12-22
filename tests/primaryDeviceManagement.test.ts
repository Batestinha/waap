import { describe, expect, it } from 'vitest';
import { PrimaryDeviceManagementService } from '../src/platform/operatorConsole/primaryDeviceManagement';
import { OnboardingError, type OnboardingView, type WorkspaceLinkView } from '../src/platform/operatorConsole/primaryDeviceOnboarding';
import { PLACEMENT_POLICY_KEY, PlacementPolicyStore } from '../src/platform/operatorConsole/primaryDevicePlacement';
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
  policy?: unknown;
  previewWrites?: boolean[];
} = {}) {
  const calls: string[] = [];
  let policyRow: { valueJson: unknown } | null = options.policy ? { valueJson: options.policy } : null;
  const botSetting = {
    findUnique: async (query: { where: { key: string } }) => (query.where.key === RELINK_STATE_KEY && options.relinkState ? { valueJson: options.relinkState }
      : query.where.key === PLACEMENT_POLICY_KEY ? policyRow : null),
    upsert: async (query: { update: { valueJson: unknown } }) => { policyRow = { valueJson: query.update.valueJson }; return {}; }
  };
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
          'session-mag': { whatsAppAccountId: 'account-mag', account: { phoneNumber: MAG }, runtimeBindings: [] },
          'session-tb1': { whatsAppAccountId: null, account: null, runtimeBindings: [{ whatsAppAccountId: 'account-tb1', account: { phoneNumber: TB1 } }] },
          'session-none': { account: null, runtimeBindings: [] }
        } as Record<string, unknown>)[query.where.id] ?? null
      },
      runtimeBinding: {},
      botSetting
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
      workspaceLinking: () => options.workspaceLink ?? null,
      identityContext: async (_slots, _users, _policy, write = true) => { options.previewWrites?.push(write); return undefined; },
      placement: new PlacementPolicyStore({ botSetting } as never, () => NOW)
    },
    audit: { record: async (entry: { action: string }) => { calls.push(`audit ${entry.action}`); } },
    log: (line) => calls.push(`log ${line}`),
    now: () => NOW
  });
  return { service, calls, finishVerify: () => verify?.resolve(), failVerify: (message: string) => verify?.reject(new Error(message)), finishLinked: (devices: Array<{ name: string; status: string }>) => linked?.resolve(devices) };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('primary device management', () => {
  it('forecasts the real target without saving, opening apps or requesting any host changes', async () => {
    const writes: boolean[] = [];
    const { service, calls } = fake({ previewWrites: writes });
    const first = await service.accountInventory();
    expect(first.preview).toMatchObject({ next: { slot: 'u0b2' }, shared: true });
    const policy = { businessShare: 100, appSharing: 'never', revision: 0 };
    expect((await service.previewPlacement({ policy })).next.slot).toBeNull();
    expect((await service.previewPlacement({ app: 'whatsapp' })).next.slot).toBe('u0a2');
    expect((await service.accountInventory()).preview).toEqual(first.preview);
    expect(writes).toEqual([false, false, false, false]);
    expect(calls).toEqual([]);
    await expect(service.previewPlacement({ policy: { ...policy, revision: 1 } })).rejects.toMatchObject({ statusCode: 409 });
    await expect(service.previewPlacement({ policy: { ...policy, accounts: {} } })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('respects the current occupant even when the draft allows sharing', async () => {
    const { service } = fake({ policy: { accounts: { 'account-mag': { appSharing: 'never' } } } });
    const policy = { businessShare: 100, appSharing: 'always', revision: 0 };
    expect((await service.previewPlacement({ policy })).next.slot).toBeNull();
    expect((await service.previewPlacement({ policy: { ...policy, businessShare: 50 } })).next.slot).toBe('u0a2');
  });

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
      'session-mag|whatsmeow': { attempts: [attempt], streak: 2, lastResult: 'failed: blocked' },
      // Baileys records from before: the WhatsApp connection is the only thing relinked now, so they are not shown.
      'session-mag|baileys': { attempts: [attempt], streak: 2, lastResult: 'failed: blocked' },
      'session-tb1|whatsmeow': { attempts: [new Date(NOW - 2 * 86_400_000).toISOString()], streak: 0 },
      'session-tb1|baileys': { attempts: [attempt], streak: 0 }
    } } });
    const mag = await f.service.account('session-mag');
    expect(mag).toMatchObject({ available: true, app: 'business', moveTo: ['whatsapp'], slot: { key: 'u0b1', androidUser: 0, account: { displayName: 'MAG' } } });
    expect(mag.relinks).toEqual([{
      providerId: 'whatsmeow', attempts: 1, limit: 6, streak: 2, lastResult: 'failed: blocked', lastAttemptAt: attempt,
      waiting: 'backoff', nextAt: new Date(Date.parse(attempt) + 30 * 60_000).toISOString()
    }]);
    // The WhatsApp connection's only attempt is older than a day and its streak ended: nothing to show.
    expect((await f.service.account('session-tb1')).relinks).toEqual([]);
    // The bot's session (through its runtime binding) finds the account too.
    expect(await f.service.account('session-tb1')).toMatchObject({ app: 'whatsapp', moveTo: ['business'], slot: { key: 'u0a1' } });
    expect(await f.service.account('session-none')).toMatchObject({ slot: null, app: null, moveTo: [] });
  });

  it('marks a previous registration only for the same number registered elsewhere and waits for confirmed cleanup', async () => {
    const source: SlotInput = { key: 'u0a1', androidUser: 0, app: 'whatsapp', index: 1, number: MAG, state: 'logged-out' };
    const spare: SlotInput = { ...source, key: 'u0a2', index: 2, number: null, state: 'free' };
    const target: SlotInput = { ...source, key: 'u0b1', app: 'business', state: 'registered' };
    const read = (first: SlotInput, last: SlotInput) => fake({ slots: [first, spare, last] }).service.status();
    const moved = await read(source, target);
    expect(moved.slots[0]).toMatchObject({ movedTo: { androidUser: 0, app: 'business' }, takesAccount: false });
    expect(moved.slots[1]!.takesAccount).toBe(false);
    expect(moved.placement?.users[0]!.apps[0]!.refusal).toContain('previous registration');
    expect((await read(source, { ...target, number: OTHER })).slots[0]!.movedTo).toBeUndefined();
    expect((await read(source, { ...target, state: 'unknown' })).slots[0]!.movedTo).toBeUndefined();
    const alone = await read(source, { ...target, state: 'logged-out' });
    expect(alone.placement?.users[0]!.apps[0]!.refusal).toContain('reserved for sign-in');
    const cleared = await read({ ...source, number: null, state: 'free' }, target);
    expect(cleared.slots[0]!.takesAccount).toBe(true);
    expect(cleared.slots[0]!.movedTo).toBeUndefined();
    expect(cleared.slots[2]).toEqual(moved.slots[2]);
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

  it('shows where new accounts go and what each Android user can still take (12-07)', async () => {
    const { service } = fake({ policy: { businessShare: 100, appSharing: 'always', accounts: { 'account-mag': { app: 'business' } }, revision: 2, updatedAt: '2026-12-07T00:00:00.000Z' } });
    const status = await service.status();
    expect(status.device?.androidUsers).toEqual([
      { id: 0, running: true, label: 'Android user 0 (owner)' },
      { id: 10, running: true, label: 'Android user 10' }
    ]);
    expect(status.placement).toMatchObject({
      businessShare: 100, appSharing: 'always', mix: { whatsapp: 1, business: 1 }, revision: 2,
      accounts: [{ whatsAppAccountId: 'account-mag', displayName: 'MAG', app: 'business' }],
      next: { slot: 'u0b2', label: 'WhatsApp Business on Android user 0 (owner)' },
    });
    expect(status.placement?.users.map((user) => [user.id, user.apps.map((app) => `${app.app} ${app.used}/${app.limit} free ${app.free}`)])).toEqual([
      [0, ['whatsapp 1/2 free 1', 'business 1/2 free 1']],
      [10, ['whatsapp 0/2 free 0']]
    ]);
    // Each app names the console account it holds, found by its number.
    expect(status.placement?.users[0]?.apps.find((app) => app.app === 'business')?.accounts).toEqual(['MAG']);
    expect(status.placement?.users[0]?.apps.find((app) => app.app === 'whatsapp')?.accounts).toHaveLength(1);
    const mag = await service.account('session-mag');
    expect(mag.placement).toEqual({ app: 'business', effectiveApp: 'business', effectiveSharing: 'always', businessShare: 100, policySharing: 'always', separateIdentities: 'never', revision: 2 });
    expect(mag.androidUserLabel).toBe('Android user 0 (owner)');
    expect(mag.moveTo).toEqual(['whatsapp']);
  });

  it("saves the policy and one account's placement, and refuses a save over a newer revision", async () => {
    const { service, calls } = fake();
    const placement = await service.updatePolicy({ businessShare: 0, appSharing: 'never', revision: 0 });
    // All in WhatsApp, never shared: the owner's WhatsApp holds TB1, and user 10's has no usable place.
    expect(placement).toMatchObject({ businessShare: 0, appSharing: 'never', revision: 1, next: { slot: null } });
    const next = placement?.next;
    expect(next && next.slot === null ? next.reason : '').toContain('WhatsApp on Android user 0 (owner) holds an account, and this account never shares an app.');
    await expect(service.updatePolicy({ businessShare: 100, appSharing: 'always', revision: 0 })).rejects.toMatchObject({ statusCode: 409 });
    await expect(service.updatePolicy({ businessShare: 101, appSharing: 'always', revision: 1 })).rejects.toMatchObject({ statusCode: 400 });
    await expect(service.updatePolicy({ businessShare: 50, appSharing: 'sometimes', revision: 1 })).rejects.toMatchObject({ statusCode: 400 });
    // A page from before the share sends the old fields: refused, nothing saved.
    await expect(service.updatePolicy({ appPreference: 'business', accountsPerApp: 2, revision: 1 })).rejects.toMatchObject({ statusCode: 400 });
    const tb1 = await service.updateAccountPlacement('session-tb1', { app: 'business', otherApp: true, appSharing: 'when-full', revision: 1 });
    expect(tb1.placement).toEqual({ app: 'business', otherApp: true, appSharing: 'when-full',
      effectiveApp: 'business', effectiveSharing: 'when-full', businessShare: 0, policySharing: 'never', separateIdentities: 'never', revision: 2 });
    // A page from before app sharing sends none: the account keeps its own.
    const kept = await service.updateAccountPlacement('session-tb1', { app: 'business', otherApp: false, revision: 2 });
    expect(kept.placement).toMatchObject({ app: 'business', appSharing: 'when-full', effectiveSharing: 'when-full', revision: 3 });
    const cleared = await service.updateAccountPlacement('session-tb1', { app: null, otherApp: false, appSharing: null, revision: 3 });
    expect(cleared.placement).toEqual({ effectiveApp: 'whatsapp', effectiveSharing: 'never', businessShare: 0, policySharing: 'never', separateIdentities: 'never', revision: 4 });
    await expect(service.updateAccountPlacement('session-none', { app: null, otherApp: false, revision: 4 })).rejects.toMatchObject({ statusCode: 404 });
    expect(calls.filter((call) => call.startsWith('audit'))).toEqual([
      'audit operator_console.primary_device.placement_changed',
      'audit operator_console.primary_device.account_placement_changed',
      'audit operator_console.primary_device.account_placement_changed',
      'audit operator_console.primary_device.account_placement_changed'
    ]);
  });
});
