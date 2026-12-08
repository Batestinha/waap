import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { androidUserKind, type Hello, type Slot } from '../packages/primary-device-protocol/src';
import { Inventory } from '../packages/primary-device/src/inventory';
import { installedApps, parseAndroidUsers } from '../packages/primary-device/src/service';
import {
  accountRequest, moveTargets, placeAccount, placementUsers, placementView, PlacementPolicyStore, PLACEMENT_POLICY_KEY,
  DEFAULT_PLACEMENT_POLICY, shareApp, type PlacementRequest, type StoredPlacementPolicy
} from '../src/platform/operatorConsole/primaryDevicePlacement';

function slot(key: string, number: string | null, state: Slot['state'] = number ? 'registered' : 'free'): Slot {
  return {
    key, number, state, profileName: null, checkedAt: null,
    androidUser: Number(/^u(\d+)/.exec(key)![1]),
    app: /^u\d+b/.test(key) ? 'business' : 'whatsapp',
    index: Number(key.slice(-1)) as 1 | 2
  };
}

/** As on the live device 12-07: the owner holds a WhatsApp and a Business account, the work profile a Business one. */
const LIVE = (): Slot[] => [
  slot('u0a1', '351910000001'), slot('u0a2', null), slot('u0b1', '351910000002'), slot('u0b2', null),
  slot('u10a1', null), slot('u10a2', null), slot('u10b1', '351910000003'), slot('u10b2', null)
];

function hello(users: Hello['device']['androidUsers']): Pick<Hello, 'device'> {
  return { device: { reachable: true, booted: true, androidUsers: users, whatsappVersion: '2.25', businessVersion: '2.25' } };
}

const KINDS = hello([{ id: 0, running: true, kind: 'owner' }, { id: 10, running: true, kind: 'work-profile' }]);
const policy = (change: Partial<StoredPlacementPolicy> = {}): StoredPlacementPolicy => ({ ...DEFAULT_PLACEMENT_POLICY, accounts: {}, ...change });
/** A new account that wants `app` (or the share's, with none), under the default sharing. */
const want = (app: PlacementRequest['app'], change: Partial<PlacementRequest> = {}): PlacementRequest =>
  ({ ...(app ? { app } : {}), otherApp: false, critical: false, appSharing: 'always', ...change });
const reason = (result: ReturnType<typeof placeAccount>) => (result.slot ? `placed in ${result.slot.key}` : result.reason);

describe('primary device placement', () => {
  it('tells the kinds of Android user apart by their flags, as the live device shows them', () => {
    expect(androidUserKind(0, 0xc13)).toBe('owner');
    expect(androidUserKind(10, 0x1030)).toBe('work-profile');
    expect(androidUserKind(13, 0x1010)).toBe('clone-profile');
    expect(androidUserKind(11, 0x400)).toBe('secondary');
    expect(androidUserKind(12, 0x10)).toBe('other');
    expect(parseAndroidUsers('Users:\n\tUserInfo{0:Owner:c13} running\n\tUserInfo{10:GIZ:1030} running\n\tUserInfo{11:a:b:400}\n')).toEqual([
      { id: 0, running: true, kind: 'owner' },
      { id: 10, running: true, kind: 'work-profile' },
      { id: 11, running: false, kind: 'secondary' }
    ]);
  });

  it('reads which WhatsApp apps each user has from dumpsys package', () => {
    const dump = (lines: string) => `Packages:\n  Package [x]:\n${lines}\n    User 0:\n      runtime permissions:\n`;
    expect(installedApps({
      whatsapp: dump('    User 0: ceDataInode=1 installed=true hidden=false\n    User 10: ceDataInode=2 installed=true hidden=false'),
      business: dump('    User 0: ceDataInode=3 installed=true hidden=false\n    User 10: ceDataInode=4 installed=false hidden=false')
    })).toEqual(new Map([[0, ['whatsapp', 'business']], [10, ['whatsapp']]]));
    // A dump that could not be read says nothing: the inventory keeps what it has.
    expect(installedApps({ whatsapp: dump('    User 0: ceDataInode=1 installed=true'), business: null })).toBeNull();
  });

  it('puts a new account in the wanted app, owner first, place 1 before place 2', () => {
    const users = placementUsers(KINDS, LIVE());
    expect(placeAccount(LIVE(), users, policy(), want('business')).slot?.key).toBe('u0b2');
    expect(placeAccount(LIVE(), users, policy(), want('whatsapp')).slot?.key).toBe('u0a2');
    const slots = LIVE().map((s) => (s.key === 'u0b2' ? { ...s, number: '351910000004', state: 'registered' as const } : s));
    expect(placeAccount(slots, users, policy(), want('business')).slot?.key).toBe('u10b2');
  });

  it('picks the app that keeps the mix closest to the Business share, and the other app when that one is full', () => {
    // LIVE holds one WhatsApp account and two Business ones.
    expect(shareApp(LIVE(), 100)).toBe('business');
    expect(shareApp(LIVE(), 0)).toBe('whatsapp');
    expect(shareApp(LIVE(), 50)).toBe('whatsapp'); // 2 of 4 beats 3 of 4
    expect(shareApp(LIVE(), 70)).toBe('business'); // 3 of 4 is 75 %, 2 of 4 is 50 %
    expect(shareApp([], 50)).toBe('business'); // a tie goes to the app the share leans to
    expect(shareApp([], 40)).toBe('whatsapp');
    const users = placementUsers(KINDS, LIVE());
    expect(placeAccount(LIVE(), users, policy({ businessShare: 50 }), want(undefined))).toMatchObject({ slot: { key: 'u0a2' }, usedOtherApp: false });
    expect(placeAccount(LIVE(), users, policy({ businessShare: 0 }), want(undefined)).slot?.key).toBe('u0a2');
    // WhatsApp full everywhere (4 accounts, Business 2): at 10 % the share picks WhatsApp, and the account goes to
    // Business; at 0 % only an account that allows it does.
    const fullWhatsApp = LIVE().map((s) => (s.app === 'whatsapp' && s.state === 'free'
      ? { ...s, number: `3519100001${s.androidUser}${s.index}`, state: 'registered' as const } : s));
    expect(shareApp(fullWhatsApp, 10)).toBe('whatsapp');
    expect(placeAccount(fullWhatsApp, users, policy({ businessShare: 10 }), want(undefined))).toMatchObject({ slot: { key: 'u0b2' }, usedOtherApp: false });
    expect(placeAccount(fullWhatsApp, users, policy({ businessShare: 0 }), want(undefined)).slot).toBeNull();
    expect(placeAccount(fullWhatsApp, users, policy({ businessShare: 0 }), want(undefined, { otherApp: true })).slot?.key).toBe('u0b2');
  });

  it('never sharing: skips apps that hold an account, and refuses with the reason when every app does', () => {
    const users = placementUsers(KINDS, LIVE());
    const isolated = policy({ appSharing: 'never' });
    const business = placeAccount(LIVE(), users, isolated, want('business', { appSharing: 'never' }));
    expect(reason(business)).toBe('No WhatsApp Business place can take another account. '
      + 'WhatsApp Business on Android user 0 (owner) holds an account, and this account never shares an app. '
      + 'WhatsApp Business on Android user 10 (work profile) holds an account, and this account never shares an app.');
    expect(placeAccount(LIVE(), users, isolated, want('business', { appSharing: 'never', otherApp: true })))
      .toMatchObject({ slot: { key: 'u10a1' }, usedOtherApp: true });
  });

  it('sharing when out of room: an app of its own first, a shared one only when none is left', () => {
    const users = placementUsers(KINDS, LIVE());
    const spread = policy({ appSharing: 'when-full', businessShare: 50 });
    // WhatsApp on user 0 holds one: WhatsApp on user 10 is an app of its own.
    expect(placeAccount(LIVE(), users, spread, want(undefined, { appSharing: 'when-full' })).slot?.key).toBe('u10a1');
    // Only Business, which holds an account on both users: it shares, owner first.
    expect(placeAccount(LIVE(), users, spread, want('business', { appSharing: 'when-full' })).slot?.key).toBe('u0b2');
    // An app of its own in the other app comes before a shared one in its own app.
    expect(placeAccount(LIVE(), users, spread, want('business', { appSharing: 'when-full', otherApp: true })))
      .toMatchObject({ slot: { key: 'u10a1' }, usedOtherApp: true });
  });

  it("respects the setting of the account already in an app", () => {
    const users = placementUsers(KINDS, LIVE());
    const holders = new Map([['u0b1', 'account-mag'], ['u10b1', 'account-giz']]);
    // MAG never shares: a new Business account goes to user 10, beside GIZ, who shares.
    const magAlone = policy({ accounts: { 'account-mag': { appSharing: 'never' } } });
    expect(placeAccount(LIVE(), users, magAlone, want('business'), holders).slot?.key).toBe('u10b2');
    // GIZ too: nowhere in Business, and the reason names the account that is in the way.
    const bothAlone = policy({ accounts: { 'account-mag': { appSharing: 'never' }, 'account-giz': { appSharing: 'never' } } });
    expect(reason(placeAccount(LIVE(), users, bothAlone, want('business'), holders)))
      .toContain('WhatsApp Business on Android user 10 (work profile) holds an account that never shares its app.');
    // MAG shares only when out of room: user 10's Business, which GIZ shares, comes first.
    const magLater = policy({ accounts: { 'account-mag': { appSharing: 'when-full' } } });
    expect(placeAccount(LIVE(), users, magLater, want('business'), holders).slot?.key).toBe('u10b2');
    const giz = LIVE().map((s) => (s.key === 'u10b2' ? { ...s, number: '351910000007', state: 'registered' as const } : s));
    expect(placeAccount(giz, users, magLater, want('business'), holders).slot?.key).toBe('u0b2');
    // Without the holders (an account the console does not know), the policy's setting applies.
    expect(placeAccount(LIVE(), users, magAlone, want('business')).slot?.key).toBe('u0b2');
  });

  it('keeps critical accounts on users that start with Android', () => {
    const secondary = [...LIVE(), slot('u11b1', null), slot('u11b2', null)];
    const withSecondary = hello([{ id: 0, running: true, kind: 'owner' }, { id: 10, running: true, kind: 'work-profile' }, { id: 11, running: true, kind: 'secondary' }]);
    const full = secondary.map((s) => (s.key === 'u0b2' || s.key === 'u10b2' ? { ...s, number: '351910000005', state: 'registered' as const } : s));
    const users = placementUsers(withSecondary, full);
    expect(placeAccount(full, users, policy(), want('business')).slot?.key).toBe('u11b1');
    const critical = placeAccount(full, users, policy(), want('business', { critical: true }));
    expect(reason(critical)).toContain('Android user 11 (secondary user) does not start with Android, so it takes no critical account.');
    // Without kinds from the device, only user 0 is known to start with Android.
    const unknown = placementUsers(hello([{ id: 0, running: true }, { id: 10, running: true }]), LIVE());
    expect(unknown.map((user) => [user.id, user.kind, user.startsWithAndroid])).toEqual([[0, 'owner', true], [10, 'unknown', null]]);
    const onOwnerFull = LIVE().map((s) => (s.key === 'u0b2' ? { ...s, number: '351910000006', state: 'registered' as const } : s));
    expect(placeAccount(onOwnerFull, unknown, policy(), want('business', { critical: true })).slot).toBeNull();
  });

  it("moves to the app on the user the number leaves first, and skips stopped users and apps that are not installed", () => {
    const slots = LIVE();
    const users = placementUsers(KINDS, slots);
    // GIZ leaves Business on user 10: WhatsApp on user 10 first, where Business offers the takeover.
    expect(placeAccount(slots, users, policy(), want('whatsapp', { nearUser: 10 })).slot?.key).toBe('u10a1');
    expect(moveTargets(slots, users, policy(), { app: 'business', androidUser: 10 }, { critical: false, appSharing: 'always' })).toEqual(['whatsapp']);
    // An account that never shares moves only to an app of its own: WhatsApp on user 10 is one.
    expect(moveTargets(slots, users, policy(), { app: 'business', androidUser: 0 }, { critical: false, appSharing: 'never' })).toEqual(['whatsapp']);
    const ownerWhatsApp = slots.map((s) => (s.key === 'u10a1' ? { ...s, number: '351910000008', state: 'registered' as const } : s));
    expect(moveTargets(ownerWhatsApp, users, policy(), { app: 'business', androidUser: 0 }, { critical: false, appSharing: 'never' })).toEqual([]);
    const stopped = placementUsers(hello([{ id: 0, running: true, kind: 'owner' }, { id: 10, running: false, kind: 'work-profile' }]), slots);
    const result = placeAccount(slots.filter((s) => s.androidUser === 10 || s.app === 'business'), stopped, policy({ appSharing: 'never' }), want('whatsapp', { appSharing: 'never' }));
    expect(reason(result)).toContain('Android user 10 (work profile) is stopped; the service does not start users yet.');
    const noBusiness = placementUsers(hello([{ id: 0, running: true, kind: 'owner', apps: ['whatsapp'] }, { id: 10, running: true, kind: 'work-profile', apps: ['whatsapp', 'business'] }]), slots);
    expect(placeAccount(slots, noBusiness, policy(), want('business')).slot?.key).toBe('u10b2');
  });

  it('counts a user only the slots name as running while the device could not list its users', () => {
    const slots = LIVE();
    expect(placementUsers(hello([]), slots).every((user) => user.running)).toBe(true);
    expect(placementUsers(null, slots).some((user) => user.running)).toBe(false);
  });

  it("shows each user's capacity and where the next accounts go", () => {
    const view = placementView(LIVE(), placementUsers(KINDS, LIVE()), policy({ accounts: { a1: { critical: 'Sign-in codes' } } }), new Map([['a1', 'Sender']]));
    expect(view.users.map((user) => [user.label, user.apps.map((app) => `${app.app} ${app.used}/${app.limit} free ${app.free}`)])).toEqual([
      ['Android user 0 (owner)', ['whatsapp 1/2 free 1', 'business 1/2 free 1']],
      ['Android user 10 (work profile)', ['whatsapp 0/2 free 2', 'business 1/2 free 1']]
    ]);
    expect(view.next).toEqual({ slot: 'u0b2', app: 'business', androidUser: 0, label: 'WhatsApp Business on Android user 0 (owner)' });
    expect(view.accounts).toEqual([{ whatsAppAccountId: 'a1', displayName: 'Sender', critical: 'Sign-in codes' }]);
    expect(view).toMatchObject({ businessShare: 100, appSharing: 'always', mix: { whatsapp: 1, business: 2 } });
    expect(accountRequest(policy({ accounts: { a1: { app: 'whatsapp', critical: 'x', appSharing: 'never' } } }), 'a1'))
      .toEqual({ app: 'whatsapp', otherApp: false, critical: true, appSharing: 'never' });
    expect(accountRequest(policy({ businessShare: 0, appSharing: 'when-full' }), null, 'business')).toEqual({ app: 'business', otherApp: false, critical: false, appSharing: 'when-full' });
    // No app of its own: the share picks when it is placed.
    expect(accountRequest(policy(), 'a2')).toEqual({ otherApp: false, critical: false, appSharing: 'always' });
  });

  it('names the accounts in each app, and counts an app whose account never shares as full', () => {
    const holders = new Map([['u0b1', 'account-mag'], ['u10b1', 'account-giz']]);
    const names = new Map([['account-mag', 'MAG'], ['account-giz', 'GIZ']]);
    const slots = LIVE().map((s) => (s.key === 'u10b2' ? { ...s, number: '351910000009', state: 'registered' as const, profileName: 'Kiosk' } : s));
    const view = placementView(slots, placementUsers(KINDS, slots), policy({ accounts: { 'account-mag': { appSharing: 'never' } } }), names, holders);
    expect(view.users.map((user) => user.apps.map((app) => `${app.app} ${app.used}/${app.limit} free ${app.free} [${app.accounts.join(', ')}]`))).toEqual([
      ['whatsapp 1/2 free 1 [An account not in this console]', 'business 1/1 free 0 [MAG]'],
      ['whatsapp 0/2 free 2 []', 'business 2/2 free 0 [GIZ, Kiosk]']
    ]);
    expect(view.users[0]!.apps[1]!.refusal).toBe('WhatsApp Business on Android user 0 (owner) holds an account that never shares its app.');
    // With the policy never sharing, every app holds one at most: all in Business leaves no place, half each one.
    const alone = placementView(LIVE(), placementUsers(KINDS, LIVE()), policy({ appSharing: 'never' }), names);
    expect(alone.users.map((user) => user.apps.map((app) => `${app.app} ${app.used}/${app.limit} free ${app.free}`))).toEqual([
      ['whatsapp 1/1 free 0', 'business 1/1 free 0'], ['whatsapp 0/1 free 1', 'business 1/1 free 0']
    ]);
    expect(alone.next).toMatchObject({ slot: null });
    expect(alone.next.slot === null ? alone.next.reason : '').toContain('holds an account, and this account never shares an app.');
    const half = placementView(LIVE(), placementUsers(KINDS, LIVE()), policy({ appSharing: 'never', businessShare: 50 }), names);
    expect(half.next).toMatchObject({ slot: 'u10a1' });
  });

  it('stores the policy with a revision and refuses a save over a newer one', async () => {
    let row: { valueJson: unknown } | null = null;
    const store = new PlacementPolicyStore({
      botSetting: {
        findUnique: async (query: { where: { key: string } }) => (query.where.key === PLACEMENT_POLICY_KEY ? row : null),
        upsert: async (query: { update: { valueJson: unknown } }) => { row = { valueJson: query.update.valueJson }; return {}; }
      }
    } as never, () => Date.parse('2026-12-07T13:00:00Z'));
    expect(await store.read()).toEqual(DEFAULT_PLACEMENT_POLICY);
    const saved = await store.update(0, (current) => ({ ...current, businessShare: 30 }));
    expect(saved).toMatchObject({ businessShare: 30, appSharing: 'always', revision: 1, updatedAt: '2026-12-07T13:00:00.000Z' });
    await expect(store.update(0, (current) => current)).rejects.toMatchObject({ statusCode: 409 });
    expect((await store.read()).revision).toBe(1);
    // A policy saved before the share and app sharing reads as the same choices, and keeps its accounts.
    row = { valueJson: { appPreference: 'whatsapp', accountsPerApp: 1, accounts: { a1: { critical: 'Sign-in codes' } }, revision: 4, updatedAt: '2026-12-07T12:00:00.000Z' } };
    // Separate identities are opt-in: a policy from before them has none.
    expect(await store.read()).toEqual({ businessShare: 0, appSharing: 'never', separateIdentities: 'never', accounts: { a1: { critical: 'Sign-in codes' } }, revision: 4,
      updatedAt: '2026-12-07T12:00:00.000Z' });
    row = { valueJson: { appPreference: 'business', accountsPerApp: 2, accounts: {}, revision: 2, updatedAt: null } };
    expect(await store.read()).toMatchObject({ businessShare: 100, appSharing: 'always', revision: 2 });
    expect((await store.update(2, (current) => current)).revision).toBe(3);
    expect(row).toMatchObject({ valueJson: { businessShare: 100, appSharing: 'always', revision: 3 } });
    expect(row!.valueJson).not.toHaveProperty('appPreference');
  });
});

describe('primary device inventory apps', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('keeps the apps the stored slots show, adds the ones the device shows, and never drops a slot', () => {
    dir = mkdtempSync(join(tmpdir(), 'inventory-'));
    const file = join(dir, 'inventory.json');
    writeFileSync(file, JSON.stringify({ slots: [slot('u0b1', '351910000002'), slot('u0b2', null)] }));
    // No PRIMARY_DEVICE_BUSINESS_USERS: Business on user 0 comes from the stored slots.
    const inventory = new Inventory(file, [0, 10]);
    expect(inventory.apps()).toEqual([{ androidUser: 0, app: 'whatsapp' }, { androidUser: 0, app: 'business' }, { androidUser: 10, app: 'whatsapp' }]);
    expect(inventory.get('u0b1')).toMatchObject({ number: '351910000002', state: 'registered' });
    inventory.addApps([{ androidUser: 0, app: 'whatsapp' }, { androidUser: 10, app: 'business' }, { androidUser: 11, app: 'business' }]);
    expect(inventory.apps().map((a) => `${a.androidUser}${a.app}`)).toEqual(['0whatsapp', '0business', '10whatsapp', '10business']);
    expect(inventory.get('u10b1')).toMatchObject({ state: 'unknown', number: null });
    expect(inventory.get('u11b1')).toBeUndefined();
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { slots: Slot[] };
    expect(saved.slots.map((s) => s.key)).toEqual(['u0a1', 'u0a2', 'u0b1', 'u0b2', 'u10a1', 'u10a2', 'u10b1', 'u10b2']);
  });
});
