import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Hello, Slot } from '../packages/primary-device-protocol/src';
import {
  IDENTITY_POLICY_FILE, IDENTITY_STATUS_FILE, IdentityChannel, identityPlan, type IdentityStatus
} from '../src/platform/operatorConsole/primaryDeviceIdentities';
import {
  accountRequest, DEFAULT_PLACEMENT_POLICY, effectiveSharing, placeAccount, placementOrder, placementUsers, placementView,
  type PlacementRequest, type StoredPlacementPolicy
} from '../src/platform/operatorConsole/primaryDevicePlacement';

function slot(key: string, number: string | null, state: Slot['state'] = number ? 'registered' : 'free'): Slot {
  return {
    key, number, state, profileName: null, checkedAt: null,
    androidUser: Number(/^u(\d+)/.exec(key)![1]),
    app: /^u\d+b/.test(key) ? 'business' : 'whatsapp',
    index: Number(key.slice(-1)) as 1 | 2
  };
}

/** The live device 12-08 and a third, empty user: the owner holds WhatsApp and Business accounts, the work profile Business. */
const SLOTS = (): Slot[] => [
  slot('u0a1', '351910000001'), slot('u0a2', null), slot('u0b1', '351910000002'), slot('u0b2', null),
  slot('u10a1', null), slot('u10a2', null), slot('u10b1', '351910000003'), slot('u10b2', null),
  slot('u11a1', null), slot('u11a2', null), slot('u11b1', null), slot('u11b2', null)
];
const HELLO: Pick<Hello, 'device'> = { device: { reachable: true, booted: true, whatsappVersion: '2.25', businessVersion: '2.25', androidUsers: [
  { id: 0, running: true, kind: 'owner' }, { id: 10, running: true, kind: 'work-profile' }, { id: 11, running: true, kind: 'secondary' }
] } };
const NOW = Date.parse('2026-12-08T18:00:00Z');

function report(free: number, identities: Record<string, Partial<IdentityStatus['identities'][string]>> = {}, on = true, applied: string | null = null): IdentityStatus {
  return {
    format: 1, at: new Date(NOW).toISOString(), applied, problem: null,
    exits: { on, up: 4, free, whenFull: 'refuse' },
    identities: Object.fromEntries(Object.entries(identities).map(([key, value]) => [key,
      { inScope: true, device: true, exit: null, direct: false, pinned: false, ...value }]))
  };
}

const policy = (change: Partial<StoredPlacementPolicy>): StoredPlacementPolicy => ({ ...DEFAULT_PLACEMENT_POLICY, accounts: {}, ...change });
/** A new account under the policy, WhatsApp only (0 % Business). */
const whatsapp = (p: StoredPlacementPolicy): PlacementRequest => ({ ...accountRequest(p, null), otherApp: false });
const plan = (slots: Slot[], p: StoredPlacementPolicy, status: IdentityStatus | null) =>
  identityPlan(slots, placementOrder(slots, placementUsers(HELLO, slots), p), p.separateIdentities, status);
const place = (slots: Slot[], p: StoredPlacementPolicy, status: IdentityStatus | null) => {
  const result = placeAccount(slots, placementUsers(HELLO, slots), p, whatsapp(p), new Map(), plan(slots, p, status));
  return result.slot ? result.slot.key : result.reason;
};

describe('separate identities', () => {
  it('decide app sharing: always never shares, until the pools run out shares only when out of room', () => {
    expect(effectiveSharing('never', 'always')).toBe('always');
    expect(effectiveSharing('until-full', 'always')).toBe('when-full');
    expect(effectiveSharing('until-full', 'never')).toBe('never');
    expect(effectiveSharing('always', 'always')).toBe('never');
    expect(accountRequest(policy({ separateIdentities: 'always' }), null).appSharing).toBe('never');
  });

  it('plans an identity for each app without an account, and keeps the ones that hold one as they are', () => {
    const until = policy({ separateIdentities: 'until-full', businessShare: 0 });
    const planned = plan(SLOTS(), until, report(1));
    // WhatsApp first (0 % Business), owner, work profile, then the secondary user: the one free exit goes to the
    // work profile's WhatsApp, the next app placement would take.
    expect(planned.get('com.whatsapp@0')).toMatchObject({ held: true, choice: null });
    expect(planned.get('com.whatsapp@10')).toMatchObject({ held: false, choice: 'own', ready: true });
    expect(planned.get('com.whatsapp@11')).toMatchObject({ choice: 'none' });
    expect(planned.get('com.whatsapp.w4b@11')).toMatchObject({ choice: 'none' });
    // An app that has an exit keeps it without taking a free one.
    const kept = plan(SLOTS(), until, report(1, { 'com.whatsapp@11': { exit: 'pt-lis-wg-201' } }));
    expect(kept.get('com.whatsapp@10')?.choice).toBe('own');
    expect(kept.get('com.whatsapp@11')?.choice).toBe('own');
    expect(kept.get('com.whatsapp.w4b@11')?.choice).toBe('none');
    // Never: no app without an account gets one. Exits off: devices only, as many as there are apps.
    expect([...plan(SLOTS(), policy({}), report(3)).values()].filter((entry) => !entry.held).map((entry) => entry.choice))
      .toEqual(['none', 'none', 'none']);
    expect([...plan(SLOTS(), until, report(0, {}, false)).values()].filter((entry) => !entry.held).every((entry) => entry.choice === 'own' && entry.ready)).toBe(true);
  });

  it('until the pools run out: an app with an identity of its own, then one without, then a shared one', () => {
    const until = policy({ separateIdentities: 'until-full', businessShare: 0 });
    expect(place(SLOTS(), until, report(2))).toBe('u10a1');
    // No exit left: the next app of its own, without an identity.
    expect(place(SLOTS(), until, report(0))).toBe('u10a1');
    expect(plan(SLOTS(), until, report(0)).get('com.whatsapp@10')?.choice).toBe('none');
    // The work profile's WhatsApp is taken, and one exit is free: the secondary user's WhatsApp gets it.
    const taken = SLOTS().map((s) => (s.key === 'u10a1' ? slot('u10a1', '351910000004') : s));
    expect(place(taken, until, report(1))).toBe('u11a1');
    // Every WhatsApp holds an account: only then is one shared, owner first.
    const full = taken.map((s) => (s.key === 'u11a1' ? slot('u11a1', '351910000005') : s));
    expect(place(full, until, report(1))).toBe('u0a2');
    // An account in an app that never shares keeps it to itself, as without identities.
    const alone = policy({ ...until, accounts: {}, appSharing: 'never' });
    expect(place(full, alone, report(1))).toContain('this account never shares an app');
  });

  it('always: an app of its own with an identity of its own, or no place at all', () => {
    const always = policy({ separateIdentities: 'always', businessShare: 0 });
    expect(place(SLOTS(), always, report(1))).toBe('u10a1');
    // No exit free: no app has one ready, and none is shared.
    expect(place(SLOTS(), always, report(0))).toContain('has no identity of its own ready: every exit has an identity');
    // Without the host's report its pools are unknown: no account goes.
    expect(place(SLOTS(), always, null)).toContain('the host does not report identities');
    // Without a channel to the host at all.
    const users = placementUsers(HELLO, SLOTS());
    expect(placeAccount(SLOTS(), users, always, whatsapp(always)).slot).toBeNull();
    // With exits off an identity is a device: every app without an account has one.
    expect(place(SLOTS(), always, report(0, {}, false))).toBe('u10a1');
  });

  it('shows each app\'s identity and the pools in the capacity view', () => {
    const until = policy({ separateIdentities: 'until-full', businessShare: 0 });
    const slots = SLOTS();
    const status = report(1, { 'com.whatsapp@0': { direct: true, pinned: true } });
    const view = placementView(slots, placementUsers(HELLO, slots), until, new Map(), new Map(), { plan: plan(slots, until, status), status });
    expect(view.identities).toEqual({ separateIdentities: 'until-full', channel: true, reported: true, exits: { on: true, up: 4, free: 1 }, problem: null });
    const apps = (user: number) => view.users.find((u) => u.id === user)!.apps;
    expect(apps(0).find((a) => a.app === 'whatsapp')?.identity).toMatchObject({ choice: 'keeps', direct: true, device: true });
    expect(apps(10).find((a) => a.app === 'whatsapp')?.identity).toMatchObject({ choice: 'own', ready: true });
    expect(apps(11).find((a) => a.app === 'whatsapp')?.identity).toMatchObject({ choice: 'none' });
    expect(view.next).toMatchObject({ slot: 'u10a1' });
    // Without a channel: the view says so, and placement goes by app sharing alone.
    const plain = placementView(slots, placementUsers(HELLO, slots), until, new Map());
    expect(plain.identities).toMatchObject({ channel: false, reported: false, exits: null });
  });
});

describe('identity channel', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const channel = () => {
    const dir = mkdtempSync(join(tmpdir(), 'identity-channel-'));
    dirs.push(dir);
    return new IdentityChannel(dir, () => NOW);
  };

  it('writes a request beside the socket once per content, with no file left behind', async () => {
    expect(IdentityChannel.fromEnv({ WABP_PRIMARY_DEVICE_SOCKET: '/run/wabp-primary-device/primary-device.sock' })?.dir).toBe('/run/wabp-primary-device');
    expect(IdentityChannel.fromEnv({ WABP_PRIMARY_DEVICE_SOCKET: 'relative.sock' })).toBeNull();
    expect(IdentityChannel.fromEnv({})).toBeNull();
    const c = channel();
    const until = policy({ separateIdentities: 'until-full', businessShare: 0 });
    const planned = plan(SLOTS(), until, report(1));
    const name = await c.request('until-full', planned);
    const written = JSON.parse(readFileSync(join(c.dir, IDENTITY_POLICY_FILE), 'utf8'));
    expect(written).toMatchObject({ format: 1, request: name, mode: 'until-full' });
    expect(written.apps).toEqual({
      'com.whatsapp.w4b@11': { identity: 'none' }, 'com.whatsapp@10': { identity: 'own' }, 'com.whatsapp@11': { identity: 'none' }
    });
    expect(readdirSync(c.dir)).toEqual([IDENTITY_POLICY_FILE]);
    writeFileSync(join(c.dir, IDENTITY_POLICY_FILE), 'changed by hand');
    expect(await c.request('until-full', planned)).toBe(name);
    expect(readFileSync(join(c.dir, IDENTITY_POLICY_FILE), 'utf8')).toBe('changed by hand');
    // A fresh identity is part of the request until the host reports it.
    const token = c.freshFor('com.whatsapp@10');
    const fresh = await c.request('until-full', planned);
    expect(fresh).not.toBe(name);
    expect(JSON.parse(readFileSync(join(c.dir, IDENTITY_POLICY_FILE), 'utf8')).apps['com.whatsapp@10']).toEqual({ identity: 'own', fresh: token });
    writeFileSync(join(c.dir, IDENTITY_STATUS_FILE), JSON.stringify(report(1, { 'com.whatsapp@10': { fresh: token } }, true, fresh)));
    await c.status();
    expect(c.pendingFresh().size).toBe(0);
  });

  it('trusts only a recent, valid report in a regular file', async () => {
    const c = channel();
    const file = join(c.dir, IDENTITY_STATUS_FILE);
    expect(await c.status()).toBeNull();
    writeFileSync(file, JSON.stringify(report(2)));
    expect((await c.status())?.exits.free).toBe(2);
    writeFileSync(file, JSON.stringify({ ...report(2), at: new Date(NOW - 3 * 60_000).toISOString() }));
    expect(await c.status()).toBeNull();
    writeFileSync(file, JSON.stringify({ ...report(2), exits: { on: true, up: -1, free: 0, whenFull: 'refuse' } }));
    expect(await c.status()).toBeNull();
    writeFileSync(file, '{not json');
    expect(await c.status()).toBeNull();
    rmSync(file);
    const elsewhere = join(c.dir, 'elsewhere.json');
    writeFileSync(elsewhere, JSON.stringify(report(2)));
    symlinkSync(elsewhere, file);
    expect(await c.status()).toBeNull();
  });

  it('waits for the host to apply a request, and gives up after the timeout', async () => {
    const c = channel();
    const file = join(c.dir, IDENTITY_STATUS_FILE);
    let slept = 0;
    const sleep = async (ms: number) => {
      slept += ms;
      if (slept === 4_000) writeFileSync(file, JSON.stringify(report(1, { 'com.whatsapp@10': {} }, true, 'req')));
    };
    expect(await c.applied('req', (s) => Boolean(s.identities['com.whatsapp@10']?.inScope), 60_000, sleep)).not.toBeNull();
    expect(slept).toBe(4_000);
    let now = NOW;
    const late = new IdentityChannel(c.dir, () => now);
    expect(await late.applied('other', () => true, 10_000, async (ms) => { now += ms; })).toBeNull();
  });

  it('says why a request cannot be written', async () => {
    const c = channel();
    // A folder where the request goes: the rename fails for any user, root included (the build runs tests as root).
    mkdirSync(join(c.dir, IDENTITY_POLICY_FILE));
    writeFileSync(join(c.dir, IDENTITY_POLICY_FILE, 'kept'), '');
    await expect(c.request('never', plan(SLOTS(), policy({}), null))).rejects.toThrow('The identity request could not be written');
    expect(statSync(join(c.dir, IDENTITY_POLICY_FILE)).isDirectory()).toBe(true);
    // No temporary file left behind.
    expect(readdirSync(c.dir)).toEqual([IDENTITY_POLICY_FILE]);
  });
});
