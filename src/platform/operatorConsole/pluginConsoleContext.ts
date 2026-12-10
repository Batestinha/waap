import type { PrismaClient, Prisma } from '@prisma/client';
import type { PluginManifest } from '../pluginRuntime/manifest';
import type { PluginManager } from '../pluginRuntime/manager/pluginManager';
import type { PluginConsoleContext, PluginConsoleMediaStore, PluginConsoleOperationDeclaration } from '../../../packages/plugin-sdk/src/console-operations';
import type { PluginDatabaseRegistry } from '../../../packages/plugin-sdk/src/database';
import { createPluginDatabaseRegistry, pluginDatabaseDirectory } from '../pluginRuntime/runtime/pluginDatabase';
import { ScopeClockService, bindScopeClockDefaults, createScopeClock, preserveStoredScopeClockDefaults } from '../governance/scopes/scopeClock';
import { PluginConsoleGroupDirectory } from './pluginConsoleGroupDirectory';
import { PluginConsoleScopeDirectory, consoleScopeExists } from './pluginConsoleScopeDirectory';
import { UnitResolver, cachedProfilesMode } from '../governance/units/unitResolver';
import { usableProfileWhere } from '../governance/units/sharedProfiles';
import { createPluginConsoleArchive, type PluginConsoleArchiveDependencies } from './pluginConsoleArchive';

export function createPluginConsoleContext(input: {
  tool?: PluginConsoleContext['tool'];
  db: PrismaClient;
  manifest: PluginManifest;
  declaration: PluginConsoleOperationDeclaration;
  runtime: { runtimeBindingId: string; whatsAppAccountId: string };
  databaseRoot: string;
  publicOrigin: string;
  manager: Pick<PluginManager, 'resolveConfig' | 'configure' | 'isEnabled'>;
  archive?: PluginConsoleArchiveDependencies | undefined;
  mediaStore?: PluginConsoleMediaStore | undefined;
  localeFor(scopeId: string): Promise<string>;
  executeRuntimeAction: PluginConsoleContext['executeRuntimeAction'];
  actorWid(): string;
  actorIdentityId(): Promise<string>;
  audit: PluginConsoleContext['audit'];
}): { context: PluginConsoleContext; close(): void } {
  const registries: PluginDatabaseRegistry[] = [];
  // Bot Profiles v2: a console scope is a profile of the shared library (settings) or a unit (plugin data).
  const profilesMode = cachedProfilesMode(input.db);
  const scopes = new PluginConsoleScopeDirectory(input.db, input.runtime.whatsAppAccountId, profilesMode);
  const groups = new PluginConsoleGroupDirectory(input.db, input.runtime, profilesMode);
  const clock = new ScopeClockService(input.db, input.runtime.whatsAppAccountId, undefined, profilesMode);
  const settingsId = (id: string) => input.tool && input.tool.domainId === id ? input.tool.profileId : id;
  const assertScope = async (scopeId: string) => {
    if (!await consoleScopeExists(input.db, input.runtime.whatsAppAccountId, scopeId, (await profilesMode()).v2)) throw forbidden('Bot Profile not found.', 404);
  };
  /** v2: a unit that is no profile keeps the time of the profile this bot uses there, else of its own defaults. */
  const clockFor = async (scopeId: string) => {
    const v2 = (await profilesMode()).v2;
    if (!v2 || await input.db.botProfile.findFirst({ where: { id: scopeId, ...usableProfileWhere(input.runtime.whatsAppAccountId, true) }, select: { id: true } })) {
      return clock.clockFor(scopeId);
    }
    const profile = await new UnitResolver(input.db, input.runtime.runtimeBindingId, { mode: profilesMode }).profileForUnit(scopeId);
    return profile ? createScopeClock(scopeId, await clock.resolve(profile)) : clock.defaultsClockFor(scopeId);
  };
  const assertOperator = () => {
    if (input.declaration.authorization !== 'operator') throw forbidden('This operation has no operator authority.');
  };
  const assertMutation = () => {
    assertOperator();
    if (input.declaration.access !== 'mutation') throw forbidden('This console operation is read-only.');
  };
  const read = async (scopeId: string) => {
    scopeId = settingsId(scopeId);
    await assertScope(scopeId);
    return input.db.pluginInstance.findUnique({ where: { pluginId_botProfileId: { pluginId: input.manifest.pluginId, botProfileId: scopeId } },
      select: { id: true, configJson: true, updatedAt: true } });
  };
  const context: PluginConsoleContext = {
    ...(input.tool ? { tool: input.tool } : {}),
    pluginId: input.manifest.pluginId,
    runtimeBindingId: input.runtime.runtimeBindingId,
    whatsAppAccountId: input.runtime.whatsAppAccountId,
    publicOrigin: input.publicOrigin,
    dataDirectory: pluginDatabaseDirectory(input.databaseRoot, input.runtime.whatsAppAccountId, input.manifest.pluginId),
    scopes,
    ...(input.archive ? { archive: createPluginConsoleArchive({ ...input.archive,
      assertOperator, assertMutation, actorWid: input.actorWid, scopes, groups }) } : {}),
    ...(input.mediaStore ? { mediaStore: input.mediaStore } : {}),
    assertScope,
    async targetsForProfile(profileId) {
      profileId = settingsId(profileId);
      assertOperator();
      await assertScope(profileId);
      if (!await input.manager.isEnabled(input.manifest.pluginId, profileId)) return [];
      const rows = await input.db.groupRegistry.findMany({ where: { runtimeBindingId: input.runtime.runtimeBindingId, enrollmentStatus: 'ENROLLED',
        standsAside: false, chatProfiles: { some: { botProfileId: profileId } } }, select: { chatId: true, displayName: true,
        communityMetadata: { select: { isCommunity: true } }, chatProfiles: { orderBy: [{ directlyAttached: 'desc' }, { id: 'asc' }], take: 1, select: { botProfileId: true } } } });
      const visible = rows.filter(row => row.chatProfiles[0]?.botProfileId === profileId);
      const units = (await profilesMode()).v2 && visible.length ? await input.db.unitChat.findMany({ where: { chatId: { in: visible.map(row => row.chatId) } },
        select: { chatId: true, unitId: true } }) : [];
      const domain = new Map(units.map(row => [row.chatId, row.unitId]));
      return visible.map(row => ({ chatId: row.chatId, name: row.displayName ?? row.chatId,
        domainId: domain.get(row.chatId) ?? profileId, kind: row.communityMetadata?.isCommunity ? 'community' : 'group' }));
    },
    localeFor: async scopeId => { await assertScope(scopeId); return input.localeFor(settingsId(scopeId)); },
    clockFor: async scopeId => { await assertScope(scopeId); return clockFor(settingsId(scopeId)); },
    openDatabases() {
      const registry = createPluginDatabaseRegistry({ rootDir: input.databaseRoot,
        whatsAppAccountId: input.runtime.whatsAppAccountId, pluginId: input.manifest.pluginId,
        declarations: input.manifest.databases ?? [], readOnly: input.declaration.access === 'read' });
      registries.push(registry);
      return registry;
    },
    configuration: {
      enabled: async scopeId => { await assertScope(scopeId); return input.manager.isEnabled(input.manifest.pluginId, settingsId(scopeId)); },
      read,
      resolve: async scopeId => {
        scopeId = settingsId(scopeId);
        await assertScope(scopeId);
        return (await input.manager.resolveConfig(input.manifest.pluginId, scopeId)).config as Record<string, unknown>;
      },
      configure: async (scopeId, config) => {
        scopeId = settingsId(scopeId);
        assertMutation(); await assertScope(scopeId);
        await input.manager.configure(input.manifest.pluginId, scopeId, config);
      },
      compareAndSet: async (scopeId, expected, config) => {
        scopeId = settingsId(scopeId);
        assertMutation();
        if (!config || typeof config !== 'object' || Array.isArray(config)) throw forbidden('Plugin configuration must be an object.', 400);
        const current = await read(scopeId);
        if (!current || current.id !== expected.id || current.updatedAt.getTime() !== expected.updatedAt.getTime()) return { count: 0 };
        const bound = input.manifest.scopeClock?.timezoneConfigPaths.length
          ? bindScopeClockDefaults(record(config), input.manifest.scopeClock, (await clockFor(scopeId)).timezone) : config;
        const parsed = input.manifest.configSchema.parse(bound);
        const preserved = preserveStoredScopeClockDefaults(parsed, input.manifest.scopeClock, record(current.configJson));
        return input.db.pluginInstance.updateMany({ where: { id: current.id, pluginId: input.manifest.pluginId, botProfileId: scopeId,
          updatedAt: expected.updatedAt, botProfile: usableProfileWhere(input.runtime.whatsAppAccountId, (await profilesMode()).v2) },
          data: { configJson: preserved as Prisma.InputJsonObject } });
      }
    },
    groups,
    async executeRuntimeAction(actionId, payload, options) {
      assertOperator();
      const action = input.manifest.externalActions?.find(candidate => candidate.actionId === actionId);
      if (!action || !actionId.startsWith(`${input.manifest.pluginId}.`)) throw forbidden('Console operation requested an undeclared runtime action.');
      if (action.access === 'mutation') assertMutation();
      return input.executeRuntimeAction(actionId, payload, options);
    },
    actorWid() { assertOperator(); return input.actorWid(); },
    async actorIdentityId() { assertMutation(); return input.actorIdentityId(); },
    async audit(action, body, target) {
      assertOperator();
      if (!action.startsWith(`${input.manifest.pluginId}.`)) throw forbidden('Console audit action owner mismatch.');
      await input.audit(action, body, target);
    }
  };
  return { context, close() { for (const registry of registries.splice(0)) registry.closeAll(); } };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function forbidden(message: string, statusCode = 403): Error { return Object.assign(new Error(message), { statusCode }); }
