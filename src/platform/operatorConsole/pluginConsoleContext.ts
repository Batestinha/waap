import { profileExtensionChats } from './pluginExtensionContext';
import type { PrismaClient, Prisma } from '@prisma/client';
import type { PluginManifest } from '../pluginRuntime/manifest';
import type { PluginManager } from '../pluginRuntime/manager/pluginManager';
import type { PluginConsoleContext, PluginConsoleMediaStore, PluginConsoleOperationDeclaration } from '../../../packages/plugin-sdk/src/console-operations';
import type { PluginDatabaseRegistry } from '../../../packages/plugin-sdk/src/database';
import { createPluginDatabaseRegistry, pluginDatabaseDirectory } from '../pluginRuntime/runtime/pluginDatabase';
import { ScopeClockService, bindScopeClockDefaults, createScopeClock, preserveStoredScopeClockDefaults } from '../governance/scopes/scopeClock';
import { PluginConsoleGroupDirectory } from './pluginConsoleGroupDirectory';
import { PluginConsoleScopeDirectory, consoleScopeExists } from './pluginConsoleScopeDirectory';
import { UnitResolver } from '../governance/units/unitResolver';
import { usableProfileWhere } from '../governance/units/sharedProfiles';
import { createPluginConsoleArchive, type PluginConsoleArchiveDependencies } from './pluginConsoleArchive';

export function createPluginConsoleContext(input: {
  unitId?: string | undefined;
  profileId?: string | undefined;
  tool?: PluginConsoleContext['tool'];
  db: PrismaClient;
  manifest: PluginManifest;
  declaration: PluginConsoleOperationDeclaration;
  runtime: { runtimeBindingId: string; whatsAppAccountId: string };
  databaseRoot: string;
  databaseHome?: import('../pluginRuntime/runtime/pluginDatabase').PluginDataHome;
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
  const home = input.databaseHome ?? { rootDir: input.databaseRoot, owner: input.runtime.whatsAppAccountId };
  const registries: PluginDatabaseRegistry[] = [];
  const unitId = input.unitId ?? (input.tool && (input.tool.target === 'group' || input.tool.target === 'community' || input.tool.domainId !== input.tool.profileId) ? input.tool.domainId : undefined);
  const scopes = new PluginConsoleScopeDirectory(input.db, input.runtime.whatsAppAccountId, unitId);
  const groups = new PluginConsoleGroupDirectory(input.db, input.runtime, input.tool);
  const clock = new ScopeClockService(input.db, input.runtime.whatsAppAccountId);
  const settingsId = (id: string) => {
    if (input.profileId && (id === input.unitId || id === input.profileId)) return input.profileId;
    if (input.tool && id === input.tool.domainId) return input.tool.profileId;
    if (input.unitId === id) throw forbidden("No Bot Profile is bound to this unit.", 403);
    return id;
  };
  const assertScope = (scopeId: string) => scopes.assertScope(scopeId);
  const assertProfile = async (scopeId: string) => {
    if (!await consoleScopeExists(input.db, input.runtime.whatsAppAccountId, scopeId)) throw forbidden('Bot Profile not found.', 404);
  };
  /** Resolve the clock from the profile selected for this operation. */
  const clockFor = async (scopeId: string) => {

    if (await input.db.botProfile.findFirst({ where: { id: scopeId, ...usableProfileWhere(input.runtime.whatsAppAccountId) }, select: { id: true } })) {
      return clock.clockFor(scopeId);
    }
    const profile = await new UnitResolver(input.db, input.runtime.runtimeBindingId).profileForUnit(scopeId);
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
    await assertProfile(scopeId);
    return input.db.pluginInstance.findUnique({ where: { pluginId_botProfileId: { pluginId: input.manifest.pluginId, botProfileId: scopeId } },
      select: { id: true, configJson: true, updatedAt: true } });
  };
  const context: PluginConsoleContext = {
    unitId: input.unitId, profileId: input.profileId,
    ...(input.tool ? { extension: input.tool, tool: input.tool } : {}),
    pluginId: input.manifest.pluginId,
    runtimeBindingId: input.runtime.runtimeBindingId,
    whatsAppAccountId: input.runtime.whatsAppAccountId,
    publicOrigin: input.publicOrigin,
    dataDirectory: pluginDatabaseDirectory(home.rootDir, home.owner, input.manifest.pluginId),
    scopes,
    ...(input.archive ? { archive: createPluginConsoleArchive({ ...input.archive,
      assertOperator, assertMutation, actorWid: input.actorWid, scopes, groups }) } : {}),
    ...(input.mediaStore ? { mediaStore: input.mediaStore } : {}),
    assertScope,
    async targetsForProfile(profileId) {
      profileId = settingsId(profileId);
      assertOperator();
      await assertProfile(profileId);
      if (!await input.manager.isEnabled(input.manifest.pluginId, profileId)) return [];
      return profileExtensionChats(input.db, input.runtime.runtimeBindingId, profileId);
    },
    localeFor: async scopeId => { await assertScope(scopeId); return input.localeFor(settingsId(scopeId)); },
    clockFor: async scopeId => { await assertScope(scopeId); return clockFor(settingsId(scopeId)); },
    openDatabases() {
      const registry = createPluginDatabaseRegistry({ rootDir: home.rootDir,
        whatsAppAccountId: home.owner, pluginId: input.manifest.pluginId,
        declarations: input.manifest.databases ?? [], readOnly: input.declaration.access === 'read' });
      registries.push(registry);
      return registry;
    },
    configuration: {
      enabled: async scopeId => { await assertProfile(settingsId(scopeId)); return input.manager.isEnabled(input.manifest.pluginId, settingsId(scopeId)); },
      read,
      resolve: async scopeId => {
        scopeId = settingsId(scopeId);
        await assertProfile(scopeId);
        return (await input.manager.resolveConfig(input.manifest.pluginId, scopeId)).config as Record<string, unknown>;
      },
      configure: async (scopeId, config) => {
        scopeId = settingsId(scopeId);
        assertMutation(); await assertProfile(scopeId);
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
          updatedAt: expected.updatedAt, botProfile: usableProfileWhere(input.runtime.whatsAppAccountId) },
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
