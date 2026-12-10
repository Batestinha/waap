import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { EnrollmentStatus } from '@prisma/client';
import { PROFILES_V2_SETTING_KEY, UnitResolver } from '../src/platform/governance/units/unitResolver';
import { PluginScopeSettings } from '../src/platform/governance/units/pluginScopeSettings';
import { withScopeClockContext } from '../src/platform/governance/scopes/scopeClockContext';
import { ScopeClockService } from '../src/platform/governance/scopes/scopeClock';
import { PluginManager } from '../src/platform/pluginRuntime/manager/pluginManager';
import { PermissionManager } from '../src/platform/governance/permissions/permissionManager';
import { AccessRestrictionService } from '../src/platform/governance/access/accessRestrictionService';
import { PermissionSuspensionService } from '../src/platform/governance/permissions/permissionSuspensionService';
import { PluginScopeResolver } from '../src/platform/pluginRuntime/runtime/pluginScopeResolver';
import { chatArchiveScopeName } from '../src/platform/chatArchive/chatArchiveNotice';
import { createPluginConsoleContext } from '../src/platform/operatorConsole/pluginConsoleContext';
import { createPluginContactCapabilities } from '../src/platform/pluginRuntime/runtime/pluginContactCapabilities';
import { createPluginCommunityOperations } from '../src/platform/pluginRuntime/runtime/pluginCommunityOperations';
import { resolveAssistantScopeLocality } from '../src/platform/nlAssistant/aiRouting';

/*
 * Two bots: A (account acct-a, binding bind-a) set up the "walking" community (its unit has the id of A's Bot Profile)
 * and a later group unit "unit-0123abcd" (no Bot Profile row). Bot B (acct-b, bind-b) acts in both with A's profile.
 * B acts in no chat of "unit-elsewhere".
 */
type Row = Record<string, unknown>;

/** Enough of Prisma's `where` for these lookups: equality, `in`, `not`, OR and AND. Anything else fails loudly. */
function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, condition]) => {
    if (condition === undefined) return true;
    if (key === 'OR') return (condition as Row[]).some((part) => matches(row, part));
    if (key === 'AND') return (condition as Row[]).every((part) => matches(row, part));
    const value = row[key];
    if (condition !== null && typeof condition === 'object' && !(condition instanceof Date)) {
      const filter = condition as Row;
      if ('in' in filter) return (filter.in as unknown[]).includes(value);
      if ('not' in filter) return value !== filter.not;
      throw new Error(`Fake database: unsupported filter on ${key}: ${JSON.stringify(filter)}`);
    }
    return value === condition;
  });
}

const enrolled = EnrollmentStatus.ENROLLED;
const profiles = (): Row[] => [
  { id: 'global-a', whatsAppAccountId: 'acct-a', kind: 'GLOBAL', name: 'Global', parentScopeId: null, timezone: 'Asia/Tokyo' },
  { id: 'global-b', whatsAppAccountId: 'acct-b', kind: 'GLOBAL', name: 'Global', parentScopeId: null, timezone: 'America/New_York' },
  { id: 'walking', whatsAppAccountId: 'acct-a', kind: 'GROUP_BUNDLE', name: 'Walking club', parentScopeId: null, timezone: 'Europe/Lisbon' },
  // A legacy profile of A whose parent is A's own defaults.
  { id: 'walking-child', whatsAppAccountId: 'acct-a', kind: 'SINGLE_GROUP', name: 'Walking child', parentScopeId: 'global-a', timezone: null }
];
const units = (): Row[] => [
  { id: 'global-a', kind: 'ACCOUNT', name: 'Global', whatsAppAccountId: 'acct-a', rootChatId: null },
  { id: 'global-b', kind: 'ACCOUNT', name: 'Global', whatsAppAccountId: 'acct-b', rootChatId: null },
  { id: 'walking', kind: 'COMMUNITY', name: 'Walking club', whatsAppAccountId: 'acct-a', rootChatId: 'root@g.us' },
  { id: 'unit-0123abcd', kind: 'GROUP', name: 'Choir', whatsAppAccountId: 'acct-a', rootChatId: 'choir@g.us' },
  { id: 'unit-elsewhere', kind: 'GROUP', name: 'Elsewhere', whatsAppAccountId: 'acct-a', rootChatId: 'far@g.us' }
];
const unitChats = (): Row[] => [
  { unitId: 'walking', chatId: 'root@g.us', createdAt: new Date(1) },
  { unitId: 'walking', chatId: 'left@g.us', createdAt: new Date(2) },
  { unitId: 'unit-0123abcd', chatId: 'choir@g.us', createdAt: new Date(3) },
  { unitId: 'unit-elsewhere', chatId: 'far@g.us', createdAt: new Date(4) }
];
const group = (runtimeBindingId: string, chatId: string, botProfileId: string | null, enrollmentStatus: EnrollmentStatus = enrolled): Row => ({
  id: `${runtimeBindingId}:${chatId}`, runtimeBindingId, chatId, displayName: chatId, enrollmentStatus, standsAside: false,
  chatProfiles: botProfileId ? [{ id: `link-${runtimeBindingId}-${chatId}`, botProfileId, directlyAttached: true }] : []
});
const groups = (): Row[] => [
  group('bind-a', 'root@g.us', 'walking'),
  group('bind-a', 'choir@g.us', 'walking'),
  group('bind-a', 'far@g.us', 'walking'),
  group('bind-b', 'root@g.us', 'walking'),
  group('bind-b', 'choir@g.us', 'walking'),
  // B has left this chat of the unit, and has none of unit-elsewhere's chats.
  group('bind-b', 'left@g.us', null, EnrollmentStatus.LEFT)
];

function fakeDb(input: { v2: boolean; withoutProfiles?: string[] }) {
  const world = {
    profiles: profiles().filter((profile) => !input.withoutProfiles?.includes(profile.id as string)),
    units: units(), unitChats: unitChats(), groups: groups(),
    plugins: [{ pluginId: 'acme.moderation', botProfileId: 'walking', enabled: true }] as Row[]
  };
  const model = (rows: () => Row[]) => ({
    findFirst: vi.fn(async (args: { where?: Row } = {}) => rows().find((row) => matches(row, args.where)) ?? null),
    findUnique: vi.fn(async (args: { where: Row }) => rows().find((row) => matches(row, args.where)) ?? null),
    findMany: vi.fn(async (args: { where?: Row } = {}) => rows().filter((row) => matches(row, args.where)))
  });
  const db = {
    world,
    botSetting: { findUnique: vi.fn(async ({ where }: { where: { key: string } }) =>
      where.key === PROFILES_V2_SETTING_KEY ? { valueJson: { enabled: input.v2 } } : null) },
    botProfile: model(() => world.profiles),
    unit: {
      ...model(() => world.units),
      // The unit resolver reads a unit's chats with it.
      findUnique: vi.fn(async ({ where }: { where: Row }) => {
        const unit = world.units.find((row) => matches(row, where));
        return unit ? { ...unit, chats: world.unitChats.filter((chat) => chat.unitId === unit.id) } : null;
      })
    },
    unitChat: model(() => world.unitChats),
    groupRegistry: {
      ...model(() => world.groups),
      findUnique: vi.fn(async ({ where }: { where: { runtimeBindingId_chatId: { runtimeBindingId: string; chatId: string } } }) => {
        const key = where.runtimeBindingId_chatId;
        return world.groups.find((row) => row.runtimeBindingId === key.runtimeBindingId && row.chatId === key.chatId) ?? null;
      })
    },
    pluginInstance: model(() => world.plugins),
    waIdentity: { findUnique: vi.fn(async ({ where }: { where: { id: string } }) => where.id === 'member' ? { id: 'member' } : null),
      findMany: vi.fn(async () => []) },
    permission: { findUnique: vi.fn(async ({ where }: { where: { action: string } }) => ({ id: 'permission-1', action: where.action })) },
    permissionOverride: { findMany: vi.fn(async () => []), createMany: vi.fn(), deleteMany: vi.fn(), updateMany: vi.fn() },
    accessRestriction: { findUnique: vi.fn(async () => null), upsert: vi.fn(async () => ({})) },
    permissionSuspension: { findUnique: vi.fn(async () => null), upsert: vi.fn(async () => ({})) },
    runtimeSetting: { findUnique: vi.fn(async () => ({ valueJson: { enabled: true } })), findFirst: vi.fn(async () => null) },
    subowner: { findFirst: vi.fn(async () => null) },
    auditLog: { findMany: vi.fn(async () => []) },
    $transaction: vi.fn(async (operation: (tx: unknown) => unknown) => operation(db))
  };
  return db;
}

function communityOperations(db: ReturnType<typeof fakeDb>, whatsAppAccountId: string) {
  // The community is the registered chat the query names: the unit's root chat in v2, the directly attached one in v1.
  const registry = {
    findMany: vi.fn(async ({ where }: { where: Row }) => where.communityMetadata ? [{ chatId: 'sub@g.us' }]
      : where.chatId === 'root@g.us' || where.chatProfiles ? [{ chatId: 'root@g.us' }] : []),
    findFirst: vi.fn(async () => null)
  };
  const operations = createPluginCommunityOperations({ db: { ...db, groupRegistry: registry } as never, whatsAppAccountId,
    runtimeBindingId: whatsAppAccountId === 'acct-a' ? 'bind-a' : 'bind-b', config: {} as never, runtimeConfig: {} as never,
    groups: {} as never, identityAddresses: {} as never, chatArchive: {} as never, transport: {
      getGroupMetadataSnapshot: vi.fn(async (chatId: string) => chatId === 'root@g.us'
        ? { chatId, isCommunity: true } : { chatId, isCommunity: false, linkedParent: 'root@g.us' }),
      getGroupCapabilities: vi.fn(async () => ({ botIsAdmin: true, botIsMember: true }))
    } as never });
  return { operations, registry };
}

const botB = (db: ReturnType<typeof fakeDb>) => ({
  units: new UnitResolver(db as never, 'bind-b'),
  scopes: new PluginScopeResolver(db as never, 'acct-b', 'bind-b'),
  plugins: new PluginManager(db as never, [], { record: async () => undefined }, { whatsAppAccountId: 'acct-b', runtimeBindingId: 'bind-b' })
});

describe('Bot Profiles v2: a crew bot in a unit another bot set up', () => {
  it("reads the clock of a shared profile, but never another bot's own defaults", async () => {
    const db = fakeDb({ v2: true });
    const clocks = new ScopeClockService(db as never, 'acct-b');
    expect(await clocks.clockFor('walking')).toMatchObject({ scopeId: 'walking', timezone: 'Europe/Lisbon', timezoneSource: { kind: 'scope', scopeId: 'walking' } });
    expect((await clocks.clockFor('global-b')).timezone).toBe('America/New_York');
    await expect(clocks.clockFor('global-a')).rejects.toThrow('Unknown scope: global-a');
    // A shared profile's chain ends at another bot's defaults: B keeps UTC where A reads its own Tokyo.
    expect(await clocks.resolve('walking-child')).toEqual({ configuredTimezone: null, effectiveTimezone: 'UTC', timezoneSource: { kind: 'default', scopeId: null } });
    expect((await new ScopeClockService(db as never, 'acct-a').resolve('walking-child')).effectiveTimezone).toBe('Asia/Tokyo');
  });

  it('times a unit by the profile this bot uses there, else by its own defaults, keyed by the unit', async () => {
    const db = fakeDb({ v2: true });
    const { units, plugins } = botB(db);
    const settings = new PluginScopeSettings(units, plugins);
    const inChat = await withScopeClockContext({ scopeId: 'walking', groupWid: 'root@g.us' }, () => settings.clockFor('walking'));
    expect(inChat).toMatchObject({ timezone: 'Europe/Lisbon' });
    expect((await settings.clockFor('unit-0123abcd')).timezone).toBe('Europe/Lisbon');
    // B acts in no chat of unit-elsewhere: the unit id is not read as a profile id (it would be "Unknown scope").
    expect(await settings.clockFor('unit-elsewhere')).toMatchObject({ scopeId: 'unit-elsewhere', timezone: 'America/New_York',
      configuredTimezone: null, timezoneSource: { kind: 'ancestor', scopeId: 'global-b' } });
    expect(db.botProfile.findFirst).not.toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 'unit-elsewhere' }) }));

    const withoutDefaults = fakeDb({ v2: true, withoutProfiles: ['global-b'] });
    const bare = botB(withoutDefaults);
    expect(await new PluginScopeSettings(bare.units, bare.plugins).clockFor('unit-elsewhere')).toMatchObject({
      scopeId: 'unit-elsewhere', timezone: 'UTC', timezoneSource: { kind: 'default', scopeId: null } });
  });

  it("keeps AI local by a shared profile and its owner's levels, never reading another bot's defaults as its own", async () => {
    const db = fakeDb({ v2: true });
    db.world.profiles.find((profile) => profile.id === 'global-a')!.assistantAiPolicy = { locality: 'local-only' };
    await expect(resolveAssistantScopeLocality(db as never, 'walking', 'acct-b')).resolves.toBe('any');
    // A's defaults keep A's legacy child profile local, for every bot that uses it.
    await expect(resolveAssistantScopeLocality(db as never, 'walking-child', 'acct-b')).resolves.toBe('local-only');
    await expect(resolveAssistantScopeLocality(db as never, 'global-a', 'acct-b')).rejects.toThrow('AI scope is unavailable.');
    await expect(resolveAssistantScopeLocality(fakeDb({ v2: false }) as never, 'walking', 'acct-b')).rejects.toThrow('AI scope is unavailable.');
  });

  it('finds the unit for role and permission grants, whichever bot set it up', async () => {
    const db = fakeDb({ v2: true });
    const permissions = new PermissionManager(db as never, { record: async () => undefined }, 'acct-b', 'bind-b');
    const reconcile = (scopeId: string) => permissions.reconcileAllows({ actorWid: 'operator@c.us', action: 'acme.moderation.post', scopeId, identityIds: [] });
    await expect(reconcile('walking')).resolves.toMatchObject({ ok: true, scopeId: 'walking', scopeName: 'Walking club' });
    await expect(reconcile('unit-0123abcd')).resolves.toMatchObject({ ok: true, scopeId: 'unit-0123abcd', scopeName: 'Choir' });
    await expect(reconcile('global-b')).resolves.toMatchObject({ ok: true, scopeId: 'global-b' });
    await expect(reconcile('global-a')).resolves.toEqual({ ok: false, reason: 'scope-not-found', scopeId: 'global-a' });
  });

  it('records access restrictions in the unit, its chats as this bot registered them', async () => {
    const db = fakeDb({ v2: true });
    const restrictions = new AccessRestrictionService(db as never, 'acct-b', 'bind-b');
    const restrict = (scopeId: string, allowedChatIds: string[]) => restrictions.restrict({ pluginId: 'acme.moderation', scopeId,
      capability: 'chat-archive.read', identityId: 'member', ref: `case-${scopeId}`, allowedChatIds, reason: 'spam' });
    await expect(restrict('walking', ['root@g.us', 'left@g.us', 'choir@g.us'])).resolves.toBe('recorded');
    expect(db.accessRestriction.upsert).toHaveBeenLastCalledWith(expect.objectContaining({
      create: expect.objectContaining({ scopeId: 'walking', allowedGroupIds: ['bind-b:left@g.us', 'bind-b:root@g.us'] }) }));
    await expect(restrict('unit-0123abcd', ['choir@g.us'])).resolves.toBe('recorded');
    expect(db.accessRestriction.upsert).toHaveBeenLastCalledWith(expect.objectContaining({
      create: expect.objectContaining({ scopeId: 'unit-0123abcd', allowedGroupIds: ['bind-b:choir@g.us'] }) }));
    await expect(restrictions.scopeTreeIds('walking')).resolves.toEqual(['walking']);
    await expect(restrict('global-a', [])).rejects.toThrow('not part of this WhatsApp account');
  });

  it("records permission suspensions in the unit for the plugins of this bot's profile there", async () => {
    const db = fakeDb({ v2: true });
    const suspensions = new PermissionSuspensionService({
      manifests: () => [{ pluginId: 'acme.moderation', name: 'Moderation', requiredPermissions: ['acme.moderation.post'] }],
      ownerIdentityId: async () => 'owner'
    }, db as never, 'acct-b', 'bind-b');
    const suspend = (scopeId: string) => suspensions.suspend({ pluginId: 'acme.moderation', scopeId, identityId: 'member',
      ref: `case-${scopeId}`, permissions: ['acme.moderation.post'], reason: 'spam' });
    await expect(suspend('walking')).resolves.toBe('recorded');
    await expect(suspend('unit-0123abcd')).resolves.toBe('recorded');
    expect(db.permissionSuspension.upsert).toHaveBeenLastCalledWith(expect.objectContaining({
      create: expect.objectContaining({ scopeId: 'unit-0123abcd', permissions: ['acme.moderation.post'] }) }));
    expect(db.pluginInstance.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { enabled: true, botProfileId: 'walking' } }));
    // Nothing of acme.moderation is on where B acts in no chat, and another bot's own level is no scope for B.
    await expect(suspend('unit-elsewhere')).rejects.toThrow('not enabled here');
    await expect(suspend('global-a')).rejects.toThrow('not part of this WhatsApp account');
  });

  it('names the archive workspace by its unit', async () => {
    const db = fakeDb({ v2: true });
    await expect(chatArchiveScopeName(db as never, 'acct-b', 'walking')).resolves.toBe('Walking club');
    await expect(chatArchiveScopeName(db as never, 'acct-b', 'unit-0123abcd')).resolves.toBe('Choir');
    await expect(chatArchiveScopeName(db as never, 'acct-b', 'global-a')).resolves.toBeUndefined();
  });

  it('opens plugin console operations on a shared profile and on a unit', async () => {
    const db = fakeDb({ v2: true });
    const { context, close } = createPluginConsoleContext({ db: db as never,
      manifest: { pluginId: 'acme.moderation', databases: [] } as never,
      declaration: { operationId: 'acme.moderation.read', authorization: 'operator', access: 'read' } as never,
      runtime: { runtimeBindingId: 'bind-b', whatsAppAccountId: 'acct-b' }, databaseRoot: tmpdir(), publicOrigin: 'https://console.example.test',
      manager: { isEnabled: vi.fn(async () => true), resolveConfig: vi.fn(), configure: vi.fn() } as never, localeFor: async () => 'en',
      executeRuntimeAction: vi.fn(), actorWid: () => 'operator@system', actorIdentityId: async () => 'operator', audit: vi.fn() });
    try {
      await expect(context.assertScope('walking')).resolves.toBeUndefined();
      await expect(context.clockFor('walking')).resolves.toMatchObject({ scopeId: 'walking', timezone: 'Europe/Lisbon' });
      await expect(context.scopes.lineage('unit-0123abcd')).resolves.toEqual(['unit-0123abcd']);
      await expect(context.scopes.descendants('walking')).resolves.toEqual(['walking']);
      // A unit that is no profile keeps the time of the profile B uses there.
      await expect(context.clockFor('unit-0123abcd')).resolves.toMatchObject({ scopeId: 'unit-0123abcd', timezone: 'Europe/Lisbon' });
      await expect(context.configuration.enabled('unit-0123abcd')).resolves.toBe(true);
      await expect(context.assertScope('global-a')).rejects.toMatchObject({ statusCode: 404 });
      await expect(context.groups.communityForScope('global-a')).rejects.toMatchObject({ statusCode: 404 });
    } finally { close(); }
  });

  it('checks contact capabilities against the unit', async () => {
    const db = fakeDb({ v2: true });
    const contacts = createPluginContactCapabilities({ db: db as never, accountId: 'acct-b',
      manifest: { pluginId: 'acme.moderation', dangerousActions: ['contact.saveToAddressBook'] } as never,
      scopes: new PluginScopeResolver(db as never, 'acct-b', 'bind-b'), enabledFor: async () => true,
      resolve: vi.fn(), contactLookupAddresses: () => [], transport: {} as never, actions: {} as never });
    await expect(contacts.readSaveReceipts('walking')).resolves.toEqual([]);
    await expect(contacts.readSaveReceipts('unit-0123abcd')).resolves.toEqual([]);
    await expect(contacts.readSaveReceipts('global-a')).rejects.toThrow('Contact scope is unavailable');
  });

  it("finds a community unit's community for subgroup suggestions by its root chat", async () => {
    const { operations, registry } = communityOperations(fakeDb({ v2: true }), 'acct-b');
    await expect(operations.resolveCommunitySuggestionTarget({ scopeId: 'walking' }))
      .resolves.toEqual({ communityJid: 'root@g.us', joinedSubgroupHintJid: 'sub@g.us' });
    expect(registry.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ chatId: 'root@g.us' }) }));
    await expect(operations.resolveCommunitySuggestionTarget({ scopeId: 'global-a' })).rejects.toThrow('does not belong to this WhatsApp account');
  });

  it('runs a unit\'s plugin jobs only where this bot acts in one of its chats', async () => {
    const { scopes } = botB(fakeDb({ v2: true }));
    expect(await scopes.resolveScope('walking')).toMatchObject({ scopeId: 'walking', botProfileId: 'walking', groupWid: 'root@g.us' });
    expect(await scopes.resolveScope('unit-elsewhere')).toBeUndefined();
    expect(await new UnitResolver(fakeDb({ v2: true }) as never, 'bind-b').profileForUnit('unit-elsewhere')).toBeNull();
    expect(await scopes.isUnit('unit-elsewhere')).toBe(true);
    // A private context's data unit is no Unit row: its jobs run as before.
    expect(await scopes.isUnit('direct:person:member')).toBe(false);
  });
});

describe('Bot Profiles v1: lookups stay with this bot\'s own profiles', () => {
  it("refuses another bot's profile everywhere it did before", async () => {
    const db = fakeDb({ v2: false });
    await expect(new ScopeClockService(db as never, 'acct-b').clockFor('walking')).rejects.toThrow('Unknown scope: walking');
    expect((await new ScopeClockService(db as never, 'acct-a').clockFor('walking')).timezone).toBe('Europe/Lisbon');
    await expect(new PermissionManager(db as never, { record: async () => undefined }, 'acct-b', 'bind-b')
      .reconcileAllows({ actorWid: 'operator@c.us', action: 'acme.moderation.post', scopeId: 'walking', identityIds: [] }))
      .resolves.toEqual({ ok: false, reason: 'scope-not-found', scopeId: 'walking' });
    await expect(new AccessRestrictionService(db as never, 'acct-b', 'bind-b').restrict({ pluginId: 'acme.moderation', scopeId: 'walking',
      capability: 'chat-archive.read', identityId: 'member', ref: 'case', allowedChatIds: [], reason: 'spam' }))
      .rejects.toThrow('not part of this WhatsApp account');
    await expect(new PermissionSuspensionService({ manifests: () => [], ownerIdentityId: async () => 'owner' }, db as never, 'acct-b', 'bind-b')
      .suspend({ pluginId: 'acme.moderation', scopeId: 'walking', identityId: 'member', ref: 'case', permissions: ['acme.moderation.post'], reason: 'spam' }))
      .rejects.toThrow('not part of this WhatsApp account');
    await expect(chatArchiveScopeName(db as never, 'acct-b', 'walking')).resolves.toBeUndefined();
    await expect(chatArchiveScopeName(db as never, 'acct-a', 'walking')).resolves.toBe('Walking club');
    await expect(communityOperations(db, 'acct-b').operations.resolveCommunitySuggestionTarget({ scopeId: 'walking' }))
      .rejects.toThrow('does not belong to this WhatsApp account');
    const own = communityOperations(db, 'acct-a');
    await expect(own.operations.resolveCommunitySuggestionTarget({ scopeId: 'walking' })).resolves.toMatchObject({ communityJid: 'root@g.us' });
    expect(own.registry.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      chatProfiles: { some: { botProfileId: 'walking', directlyAttached: true } } }) }));
    expect(db.unit.findFirst).not.toHaveBeenCalled();
  });

  it('keeps the unit resolver identity, so the clock and jobs are unchanged', async () => {
    const db = fakeDb({ v2: false });
    const { units, plugins, scopes } = botB(db);
    // v1: a unit is this bot's own profile; another bot's profile is unknown as before.
    await expect(new PluginScopeSettings(units, plugins).clockFor('walking')).rejects.toThrow('Unknown scope: walking');
    expect(await scopes.scopesAreUnits()).toBe(false);
  });
});
