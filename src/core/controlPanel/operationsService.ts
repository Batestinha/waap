import {
  EnrollmentStatus,
  ManagementMode,
  OutboxStatus,
  PluginInstallationStatus,
  type PrismaClient
} from '@prisma/client';
import { prisma } from '../../db/prisma';
import { CommandRouter } from '../../router/commandRouter';
import { registerHelpCommand } from '../../router/help';
import { registerOwnerCommands } from '../ownerManager/commands';
import { OwnerManager } from '../ownerManager/ownerManager';
import { SubownerManager } from '../subownerManager/subownerManager';
import { registerSubownerCommands } from '../subownerManager/commands';
import { PermissionManager } from '../permissionManager/permissionManager';
import { registerPermissionCommands } from '../permissionManager/commands';
import { AccountManager } from '../accountManager/accountManager';
import { registerAccountCommands } from '../accountManager/commands';
import { GroupManager } from '../groupManager/groupManager';
import { registerGroupCommands } from '../groupManager/commands';
import { ScopeManager } from '../scopeManager/scopeManager';
import { registerScopeCommands } from '../scopeManager/commands';
import { AuditService, registerAuditCommands } from '../audit';
import { OpsService, registerOpsCommands } from '../ops';
import { OutboxService } from '../../outbox/outboxService';
import { PluginManager } from '../../platform/plugins/manager/pluginManager';
import { registerPluginCommands } from '../../platform/plugins/manager/commands';
import { pluginManagerOptionsFromConfig } from '../../platform/plugins/manager/pluginConfig';
import { BUNDLED_PLUGINS } from '../../platform/plugins/registry';
import { I18nService, registerLanguageCommands } from '../i18n';
import { BotSettingsService } from '../botSettings';
import { ChatArchiveService } from '../chatArchive';
import { DecisionPollManager } from '../decisionPolls/decisionPollManager';
import { loadConfig, type AppConfig } from '../../config';
import type { PanelCommandSummary, PanelDatabaseStatus, PanelOverview } from './types';
import { PrismaAuditLogger } from '../../audit/auditLog';
import { PluginStoreService } from './pluginStoreService';

const REQUIRED_PANEL_TABLES = [
  'GroupRegistry',
  'PluginInstance',
  'PluginInstallation',
  'PluginRegistrySource',
  'OutboxMessage',
  'AuditLog',
  'BotSetting',
  'LanguagePackInstallation',
  'WaMessageSearchDocument'
] as const;

export class ControlPanelOperationsService {
  private readonly groups: GroupManager;
  private readonly scopes: ScopeManager;
  private readonly permissions: PermissionManager;
  private readonly audit: AuditService;
  private readonly ops: OpsService;
  private readonly pluginStore: PluginStoreService;
  private readonly settings: BotSettingsService;
  private readonly chatArchive: ChatArchiveService;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly config: AppConfig = loadConfig()
  ) {
    this.groups = new GroupManager(db);
    this.scopes = new ScopeManager(db);
    this.permissions = new PermissionManager(db);
    this.audit = new AuditService(db);
    this.ops = new OpsService(db);
    this.pluginStore = new PluginStoreService(db, config);
    this.settings = new BotSettingsService(db);
    this.chatArchive = new ChatArchiveService(db);
  }

  async databaseStatus(): Promise<PanelDatabaseStatus> {
    try {
      const rows = await this.db.$queryRaw<Array<{ table_name: string }>>`
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name IN (
            'GroupRegistry',
            'PluginInstance',
            'PluginInstallation',
            'PluginRegistrySource',
            'OutboxMessage',
            'AuditLog',
            'BotSetting',
            'LanguagePackInstallation',
            'WaMessageSearchDocument'
          )
      `;
      const existing = new Set(rows.map((row) => row.table_name));
      const missingTables = REQUIRED_PANEL_TABLES.filter((table) => !existing.has(table));
      if (missingTables.length > 0) {
        return {
          ok: false,
          connected: true,
          migrated: false,
          reason: 'schema-missing',
          message: `Database schema is missing required table(s): ${missingTables.join(', ')}. Run npm run prisma:migrate.`,
          missingTables
        };
      }
      return {
        ok: true,
        connected: true,
        migrated: true
      };
    } catch (error) {
      return {
        ok: false,
        connected: false,
        migrated: false,
        reason: 'unreachable',
        message: error instanceof Error ? error.message : String(error)
      };
    }
  }

  async overview(): Promise<PanelOverview> {
    const database = await this.databaseStatus();
    if (!database.ok) {
      return emptyOverview(database);
    }

    const [
      groups,
      enabledPluginInstances,
      pluginInstallations,
      outboxCounts,
      auditCount
    ] = await Promise.all([
      this.db.groupRegistry.findMany({ select: { enrollmentStatus: true, managementMode: true } }),
      this.db.pluginInstance.count({ where: { enabled: true } }),
      this.db.pluginInstallation.findMany({
        where: { status: PluginInstallationStatus.INSTALLED },
        select: { trustLevel: true }
      }),
      this.db.outboxMessage.groupBy({
        by: ['status'],
        _count: { status: true }
      }),
      this.db.auditLog.count({
        where: {
          createdAt: {
            gte: new Date(Date.now() - 24 * 60 * 60 * 1000)
          }
        }
      })
    ]);

    return {
      generatedAt: new Date().toISOString(),
      database,
      instances: {
        total: 0,
        running: 0,
        whatsappRuntimeEnabled: 0
      },
      groups: {
        total: groups.length,
        byEnrollmentStatus: enumCounts(EnrollmentStatus, groups.map((group) => group.enrollmentStatus)),
        byManagementMode: enumCounts(ManagementMode, groups.map((group) => group.managementMode))
      },
      plugins: {
        installed: pluginInstallations.length,
        enabledInstances: enabledPluginInstances,
        trust: pluginInstallations.reduce<Record<string, number>>((counts, installation) => {
          counts[installation.trustLevel] = (counts[installation.trustLevel] ?? 0) + 1;
          return counts;
        }, {})
      },
      outbox: {
        byStatus: {
          ...enumCounts(OutboxStatus, []),
          ...Object.fromEntries(outboxCounts.map((entry) => [entry.status, entry._count.status]))
        }
      },
      recentAuditCount: auditCount
    };
  }

  async groupsList(filter?: string | undefined) {
    const database = await this.databaseStatus();
    if (!database.ok) {
      return { ok: true, groups: [], database };
    }
    return this.groups.listGroups(filter);
  }

  async scopesList() {
    const database = await this.databaseStatus();
    if (!database.ok) {
      return [];
    }
    return this.scopes.listScopes();
  }

  async scopeTree(rootScopeId?: string | undefined) {
    const database = await this.databaseStatus();
    if (!database.ok) {
      return { roots: [], database };
    }
    return this.scopes.buildTree(rootScopeId);
  }

  async pluginStoreOverview() {
    const database = await this.databaseStatus();
    if (!database.ok) {
      return {
        generatedAt: new Date().toISOString(),
        coreApiVersion: '',
        policy: {
          allowSideload: this.config.PLUGIN_ALLOW_SIDELOAD,
          allowLocalDev: this.config.PLUGIN_ALLOW_LOCAL_DEV,
          allowUnverifiedLoad: this.config.PLUGIN_ALLOW_UNVERIFIED_LOAD,
          trustedKeyCount: 0
        },
        registries: [],
        plugins: [],
        installations: [],
        instances: [],
        skippedRuntimePlugins: [],
        database
      };
    }
    return this.pluginStore.getStore();
  }

  async pluginStoreDetail(pluginId: string) {
    const database = await this.databaseStatus();
    if (!database.ok) {
      return { plugin: null, registryVersions: [], installation: null, packageManifest: null, enabledScopes: [], dependencyStatus: [], database };
    }
    return this.pluginStore.getPlugin(pluginId);
  }

  async pluginRegistrySources() {
    const database = await this.databaseStatus();
    if (!database.ok) {
      return [];
    }
    return this.pluginStore.listRegistrySources();
  }

  async addPluginRegistrySource(input: Parameters<PluginStoreService['addRegistrySource']>[0]) {
    return this.pluginStore.addRegistrySource(input);
  }

  async updatePluginRegistrySource(id: string, input: Parameters<PluginStoreService['updateRegistrySource']>[1]) {
    return this.pluginStore.updateRegistrySource(id, input);
  }

  async deletePluginRegistrySource(id: string) {
    return this.pluginStore.deleteRegistrySource(id);
  }

  async checkPluginRegistrySource(id: string) {
    return (await this.pluginStore.checkRegistrySource(id)).status;
  }

  async installPlugin(input: { pluginId: string; version?: string | undefined }) {
    return this.pluginStore.install(input.pluginId, input.version);
  }

  async updatePlugin(input: { pluginId: string; version?: string | undefined }) {
    return this.pluginStore.update(input.pluginId, input.version);
  }

  async removePlugin(input: { pluginId: string; force?: boolean | undefined }) {
    return this.pluginStore.remove(input.pluginId, input.force);
  }

  async verifyPlugin(input: { pluginId: string }) {
    return this.pluginStore.verify(input.pluginId);
  }

  async trustPlugin(input: { pluginId: string; trustLevel: 'VERIFIED' | 'LOCAL_DEV' | 'UNSAFE' }) {
    return this.pluginStore.trust(input.pluginId, input.trustLevel);
  }

  async sideloadPlugin(input: { sourceKind: string; sourceUri: string; trustLevel?: 'VERIFIED' | 'LOCAL_DEV' | 'UNSAFE' | undefined }) {
    return this.pluginStore.sideload(input);
  }

  async enablePluginScope(input: { pluginId: string; scopeId: string }) {
    return this.pluginStore.enable(input.pluginId, input.scopeId);
  }

  async disablePluginScope(input: { pluginId: string; scopeId: string }) {
    return this.pluginStore.disable(input.pluginId, input.scopeId);
  }

  async configurePluginScope(input: { pluginId: string; scopeId: string; config?: unknown }) {
    return this.pluginStore.configure(input.pluginId, input.scopeId, input.config ?? {});
  }

  async permissionsView(filter?: string | undefined) {
    const database = await this.databaseStatus();
    if (!database.ok) {
      return { roles: [], assignments: [], overrides: [], database };
    }
    const parsedFilter = filter ? { kind: 'query' as const, value: filter } : undefined;
    const [roles, assignments, overrides] = await Promise.all([
      this.permissions.listRoles(),
      this.permissions.listAssignments(parsedFilter),
      this.permissions.listOverrides(parsedFilter)
    ]);
    return { roles, assignments, overrides };
  }

  async auditRecent(input: { action?: string | undefined; limit?: number | undefined }) {
    const database = await this.databaseStatus();
    if (!database.ok) {
      return [];
    }
    return this.audit.listRecentAuditEvents({
      ...(input.action ? { action: input.action } : {}),
      limit: boundedLimit(input.limit, 50, 200)
    });
  }

  async outbox(input: { status?: OutboxStatus | undefined; limit?: number | undefined }) {
    const database = await this.databaseStatus();
    if (!database.ok) {
      return [];
    }
    return this.ops.listOutbox({
      ...(input.status ? { status: input.status } : {}),
      limit: boundedLimit(input.limit, 50, 200)
    });
  }

  async botSettings() {
    const database = await this.databaseStatus();
    if (!database.ok) {
      return [];
    }
    return this.db.botSetting.findMany({ orderBy: [{ key: 'asc' }] });
  }

  async languagePacks() {
    const database = await this.databaseStatus();
    if (!database.ok) {
      return [];
    }
    return this.db.languagePackInstallation.findMany({
      orderBy: [{ scopeKind: 'asc' }, { scopeId: 'asc' }, { locale: 'asc' }, { packId: 'asc' }]
    });
  }

  async chatSearch(input: {
    query?: string | undefined;
    chatId?: string | undefined;
    authorWid?: string | undefined;
    limit?: number | undefined;
  }) {
    const database = await this.databaseStatus();
    if (!database.ok) {
      return [];
    }
    if (!input.query?.trim()) {
      return [];
    }
    return this.chatArchive.search({
      query: input.query,
      ...(input.chatId ? { chatIds: [input.chatId] } : {}),
      ...(input.authorWid ? { authorWid: input.authorWid } : {}),
      limit: boundedLimit(input.limit, 20, 100)
    });
  }

  commandInventory(): PanelCommandSummary[] {
    const router = new CommandRouter();
    const i18n = new I18nService({ db: this.db });
    const ownerManager = new OwnerManager(this.config, this.db, new PrismaAuditLogger(this.db), i18n);
    const permissionManager = new PermissionManager(this.db);
    const pluginManager = new PluginManager(
      this.db,
      BUNDLED_PLUGINS.map((plugin) => plugin.manifest),
      new PrismaAuditLogger(this.db),
      pluginManagerOptionsFromConfig(this.config)
    );
    const decisionPollManager = new DecisionPollManager();

    registerHelpCommand(router);
    registerOwnerCommands(router, ownerManager, decisionPollManager, async () => false);
    registerSubownerCommands(router, new SubownerManager(this.db));
    registerAccountCommands(router, new AccountManager(this.db));
    registerPermissionCommands(router, permissionManager);
    registerGroupCommands(router, new GroupManager(this.db));
    registerScopeCommands(router, new ScopeManager(this.db));
    registerAuditCommands(router, new AuditService(this.db));
    registerOpsCommands(router, new OpsService(this.db), new OutboxService(this.db));
    registerPluginCommands(router, pluginManager, permissionManager);
    registerLanguageCommands(router, i18n);

    return router.listCommands().map((command) => ({
      command: `/${command.namespace}${command.subcommand === '*' ? '' : ` ${command.subcommand}`}`,
      namespace: command.namespace,
      subcommand: command.subcommand,
      plane: command.metadata.plane,
      mutation: command.metadata.mutation,
      dangerous: command.metadata.dangerous ?? false,
      permission: command.metadata.permission,
      requiredAccessPlane: command.metadata.requiredAccessPlane,
      auditAction: command.metadata.auditAction,
      usage: command.metadata.help?.usage,
      familyKey: command.metadata.help?.familyKey,
      descriptionKey: command.metadata.help?.descriptionKey
    }));
  }
}

function emptyOverview(database: PanelDatabaseStatus): PanelOverview {
  return {
    generatedAt: new Date().toISOString(),
    database,
    instances: {
      total: 0,
      running: 0,
      whatsappRuntimeEnabled: 0
    },
    groups: {
      total: 0,
      byEnrollmentStatus: enumCounts(EnrollmentStatus, []),
      byManagementMode: enumCounts(ManagementMode, [])
    },
    plugins: {
      installed: 0,
      enabledInstances: 0,
      trust: {}
    },
    outbox: {
      byStatus: enumCounts(OutboxStatus, [])
    },
    recentAuditCount: 0
  };
}

function enumCounts<T extends string>(values: Record<string, T>, entries: T[]): Record<T, number> {
  const counts = Object.fromEntries(Object.values(values).map((value) => [value, 0])) as Record<T, number>;
  for (const entry of entries) {
    counts[entry] = (counts[entry] ?? 0) + 1;
  }
  return counts;
}

function boundedLimit(value: number | undefined, fallback: number, max: number): number {
  if (!Number.isInteger(value) || !value || value <= 0) {
    return fallback;
  }
  return Math.min(value, max);
}
