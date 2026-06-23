import { z } from 'zod';
import { OutboxStatus } from '@prisma/client';
import type { OperatorConsoleModule } from './moduleRegistry';
import type { OperatorConsoleNavGroup } from './types';
import { operatorConsoleActionsForDomain } from './actionDefinitions';

const envFileParamsSchema = z.object({
  envFile: z.string().min(1)
});

const profileActionBodySchema = z.object({
  settings: z.unknown().optional()
});

const profileNamesBodySchema = z.object({
  botAccountDisplayName: z.string().trim().nullable().optional(),
  botProfileDisplayName: z.string().trim().nullable().optional()
});

const tailscaleStartOnBootSchema = z.object({
  enabled: z.boolean()
});

const pluginIdBodySchema = z.object({
  pluginId: z.string().min(1),
  version: z.string().min(1).optional()
});

const pluginIdParamSchema = z.object({
  pluginId: z.string().min(1)
});

const pluginRegistryParamSchema = z.object({
  id: z.string().min(1)
});

const pluginRegistryCreateSchema = z.object({
  name: z.string().trim().min(1).optional(),
  url: z.string().url(),
  enabled: z.boolean().optional(),
  trustLabel: z.string().trim().min(1).optional()
});

const pluginRegistryUpdateSchema = z.object({
  name: z.string().trim().min(1).nullable().optional(),
  url: z.string().url().optional(),
  enabled: z.boolean().optional(),
  trustLabel: z.string().trim().min(1).nullable().optional()
});

const pluginRemoveBodySchema = z.object({
  pluginId: z.string().min(1),
  force: z.boolean().optional().default(false)
});

const pluginTrustBodySchema = z.object({
  pluginId: z.string().min(1),
  trustLevel: z.enum(['VERIFIED', 'LOCAL_DEV', 'UNSAFE'])
});

const pluginSideloadBodySchema = z.object({
  sourceKind: z.enum(['directory', 'archive', 'signed_bundle', 'npm', 'git']),
  sourceUri: z.string().min(1),
  trustLevel: z.enum(['VERIFIED', 'LOCAL_DEV', 'UNSAFE']).optional()
});

const pluginScopeBodySchema = z.object({
  pluginId: z.string().min(1),
  scopeId: z.string().min(1)
});

const pluginScopeConfigBodySchema = pluginScopeBodySchema.extend({
  config: z.unknown().default({})
});

const NAV_GROUPS = {
  runtimeRecovery: { id: 'runtime-recovery', label: 'Runtime & Recovery', order: 20 },
  policyGovernance: { id: 'policy-governance', label: 'Policy & Governance', order: 30 },
  plugins: { id: 'plugins', label: 'Plugins', order: 40 },
  operationsData: { id: 'operations-data', label: 'Operations & Data', order: 50 }
} satisfies Record<string, OperatorConsoleNavGroup>;

export function createDefaultOperatorConsoleModules(): OperatorConsoleModule[] {
  return [
    overviewModule(),
    bootstrapRecoveryModule(),
    tailscaleAccessModule(),
    botProfilesModule(),
    whatsappConnectionModule(),
    groupsScopesModule(),
    accessPermissionsModule(),
    pluginsModule(),
    languageModule(),
    chatArchiveModule()
  ];
}

function tailscaleAccessModule(): OperatorConsoleModule {
  return {
    manifest: {
      id: 'tailscale-access',
      title: 'Tailscale Access',
      description: 'One-click private tailnet access to the operator console through a managed Docker Compose sidecar.',
      navOrder: 25,
      permissions: ['operator_console.read', 'bot.runtime.manage'],
      pages: [{
        id: 'tailscale-access',
        title: 'Tailscale Access',
        navLabel: 'Tailscale Access',
        description: 'One-click private tailnet access to the operator console through a managed Docker Compose sidecar.',
        path: '#tailscale-access',
        apiPath: '/api/v1/tailscale-access',
        renderer: 'tailscaleAccess',
        order: 25,
        navGroup: NAV_GROUPS.runtimeRecovery,
        mutation: 'durable',
        dangerous: true,
        permission: 'bot.runtime.manage'
      }]
    },
    registerRoutes(server, deps) {
      server.get('/api/v1/tailscale-access', async () => deps.tailscale.state());
      server.post('/api/v1/tailscale-access/connect', async () => deps.tailscale.connect());
      server.post('/api/v1/tailscale-access/disconnect', async () => deps.tailscale.disconnect());
      server.patch('/api/v1/tailscale-access/start-on-boot', async (request) => {
        const body = tailscaleStartOnBootSchema.parse(request.body ?? {});
        return deps.tailscale.setStartOnBoot(body.enabled);
      });
    }
  };
}

function bootstrapRecoveryModule(): OperatorConsoleModule {
  return dataModule({
    id: 'bootstrap-recovery',
    title: 'Bootstrap & Recovery',
    description: 'Minimal Compose bootstrap, recovery console access, secrets, and env-backed startup controls.',
    navOrder: 20,
    apiPath: '/api/v1/operator-console/controls',
    renderer: 'bootstrapRecovery',
    navGroup: NAV_GROUPS.runtimeRecovery,
    permissions: ['operator_console.read', 'bot.runtime.manage'],
    register(server, deps) {
      server.get('/api/v1/remote-access', async () => deps.profiles.remoteAccessSettings());
      server.post('/api/v1/remote-access', async (request) => deps.profiles.saveRemoteAccessSettings(request.body));
    }
  });
}

function containerRuntimeModule(): OperatorConsoleModule {
  return {
    manifest: {
      id: 'container-runtime',
      title: 'Container Runtime',
      description: 'Docker Compose services, lifecycle actions, migrations, logs, image/build status, and named volumes.',
      navOrder: 30,
      permissions: ['operator_console.read', 'bot.runtime.manage'],
      actions: operatorConsoleActionsForDomain('container-runtime'),
      pages: [{
        id: 'container-runtime',
        title: 'Container Runtime',
        navLabel: 'Container Runtime',
        description: 'Docker Compose services, lifecycle actions, migrations, logs, image/build status, and named volumes.',
        path: '#container-runtime',
        apiPath: '/api/v1/container-runtime',
        renderer: 'containerRuntime',
        order: 30,
        navGroup: NAV_GROUPS.runtimeRecovery,
        mutation: 'durable',
        dangerous: true,
        permission: 'bot.runtime.manage'
      }]
    },
    registerRoutes(server, deps) {
      server.get('/api/v1/container-runtime', async () => deps.profiles.containerRuntimeState());
      server.get('/api/v1/profiles', async () => deps.profiles.launcherState());
      server.post('/api/v1/profiles', async (request) => {
        await deps.profiles.createProfile(request.body);
        return deps.profiles.launcherState();
      });
      server.get('/api/v1/profiles/:envFile', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        return deps.profiles.profileState(decodeURIComponent(envFile));
      });
      server.post('/api/v1/profiles/:envFile/settings', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        await deps.profiles.saveSettings(decodeURIComponent(envFile), request.body);
        return deps.profiles.profileState(decodeURIComponent(envFile));
      });
      server.post('/api/v1/profiles/:envFile/start', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        const body = profileActionBodySchema.parse(request.body ?? {});
        await deps.profiles.startBot(decodeURIComponent(envFile), body.settings);
        return deps.profiles.profileState(decodeURIComponent(envFile));
      });
      server.post('/api/v1/profiles/:envFile/stop', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        await deps.profiles.stopBot(decodeURIComponent(envFile));
        return deps.profiles.profileState(decodeURIComponent(envFile));
      });
      server.get('/api/v1/profiles/:envFile/logs', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        const state = await deps.profiles.profileState(decodeURIComponent(envFile));
        return { envFile: state.envFile, logs: state.logs, logPath: state.logPath };
      });
    }
  };
}

function botProfilesModule(): OperatorConsoleModule {
  return dataModule({
    id: 'bot-profiles',
    title: 'Bot Profiles',
    description: 'Configure bot profiles, display names, account grouping, and per-profile runtime settings.',
    navOrder: 35,
    apiPath: '/api/v1/profiles',
    renderer: 'profiles',
    navGroup: NAV_GROUPS.runtimeRecovery,
    permissions: ['operator_console.read', 'bot.runtime.manage'],
    register(server, deps) {
      server.get('/api/v1/profiles', async () => deps.profiles.launcherState());
      server.post('/api/v1/profiles', async (request) => {
        await deps.profiles.createProfile(request.body);
        return deps.profiles.launcherState();
      });
      server.get('/api/v1/profiles/:envFile', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        return deps.profiles.profileState(decodeURIComponent(envFile));
      });
      server.post('/api/v1/profiles/:envFile/settings', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        await deps.profiles.saveSettings(decodeURIComponent(envFile), request.body);
        return deps.profiles.profileState(decodeURIComponent(envFile));
      });
      server.post('/api/v1/profiles/:envFile/start', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        const body = profileActionBodySchema.parse(request.body ?? {});
        await deps.profiles.startBot(decodeURIComponent(envFile), body.settings);
        return deps.profiles.profileState(decodeURIComponent(envFile));
      });
      server.post('/api/v1/profiles/:envFile/stop', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        await deps.profiles.stopBot(decodeURIComponent(envFile));
        return deps.profiles.profileState(decodeURIComponent(envFile));
      });
      server.get('/api/v1/profiles/:envFile/logs', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        const state = await deps.profiles.profileState(decodeURIComponent(envFile));
        return { envFile: state.envFile, logs: state.logs, logPath: state.logPath };
      });
      server.patch('/api/v1/profiles/:envFile/names', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        return deps.profiles.saveProfileNames(decodeURIComponent(envFile), profileNamesBodySchema.parse(request.body ?? {}));
      });
    }
  });
}

function runtimeBridgeModule(): OperatorConsoleModule {
  return dataModule({
    id: 'runtime-bridge',
    title: 'Runtime Bridge',
    description: 'Bot health reachability, internal admin token state, and live WhatsApp action availability.',
    navOrder: 40,
    apiPath: '/api/v1/runtime-bridge',
    renderer: 'runtimeBridge',
    navGroup: NAV_GROUPS.runtimeRecovery,
    permissions: ['operator_console.read', 'bot.runtime.manage'],
    register(server, deps) {
      server.get('/api/v1/runtime-bridge', async () => deps.profiles.runtimeBridgeStatus());
      server.get('/api/v1/profiles/:envFile/runtime-bridge', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        return deps.profiles.runtimeBridgeStatus(decodeURIComponent(envFile));
      });
    }
  });
}

function whatsappConnectionModule(): OperatorConsoleModule {
  return dataModule({
    id: 'whatsapp-connection',
    title: 'Bot Accounts',
    description: 'WhatsApp bot accounts, runtime auth, pairing, and Chromium controls for the bot service.',
    navOrder: 50,
    apiPath: '/api/v1/whatsapp-connection',
    renderer: 'whatsappConnection',
    navGroup: NAV_GROUPS.runtimeRecovery,
    permissions: ['operator_console.read', 'bot.runtime.manage'],
    actions: [
      ...operatorConsoleActionsForDomain('container-runtime').filter((action) =>
        action.id === 'compose.bot.start' ||
        action.id === 'compose.bot.stop' ||
        action.id === 'compose.bot.restart'
      ),
      ...operatorConsoleActionsForDomain('whatsapp-connection')
    ],
    register(server, deps) {
      server.get('/api/v1/whatsapp-connection', async () => deps.profiles.whatsappConnectionStatus());
      server.get('/api/v1/profiles/:envFile/whatsapp-connection', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        return deps.profiles.whatsappConnectionStatus(decodeURIComponent(envFile));
      });
    }
  });
}

function runtimePolicyModule(): OperatorConsoleModule {
  return dataModule({
    id: 'runtime-policy',
    title: 'Runtime Policy',
    description: 'DB-backed RuntimeSetting and BotSetting controls, pending restart state, and raw advanced DB setting view.',
    navOrder: 60,
    apiPath: '/api/v1/settings',
    renderer: 'runtimePolicy',
    navGroup: NAV_GROUPS.policyGovernance,
    register(server, deps) {
      server.get('/api/v1/settings', async () => deps.operations.botSettings());
    }
  });
}

function groupsScopesModule(): OperatorConsoleModule {
  return dataModule({
    id: 'groups-scopes',
    title: 'Groups & Scopes',
    description: 'Managed group inventory, group capability state, and scope hierarchy.',
    navOrder: 70,
    apiPath: '/api/v1/groups',
    renderer: 'groupsScopes',
    navGroup: NAV_GROUPS.policyGovernance,
    permissions: ['operator_console.read'],
    actions: [
      ...operatorConsoleActionsForDomain('groups'),
      ...operatorConsoleActionsForDomain('scopes')
    ],
    register(server, deps) {
      server.get('/api/v1/groups', async (request) => {
        const query = request.query as { filter?: string | undefined };
        return deps.operations.groupsList(query.filter);
      });
      server.get('/api/v1/scopes', async () => deps.operations.scopesDump());
      server.get('/api/v1/scopes/tree', async (request) => {
        const query = request.query as { rootScopeId?: string | undefined };
        return deps.operations.scopeTree(query.rootScopeId);
      });
    }
  });
}

function accessPermissionsModule(): OperatorConsoleModule {
  return dataModule({
    id: 'access-permissions',
    title: 'Access & Permissions',
    description: 'Bot-admin access, roles, assignments, overrides, identities, and permissions.',
    navOrder: 80,
    apiPath: '/api/v1/permissions',
    renderer: 'permissions',
    navGroup: NAV_GROUPS.policyGovernance,
    permissions: ['operator_console.read', 'permission.inspect'],
    actions: operatorConsoleActionsForDomain('permissions'),
    register(server, deps) {
      server.get('/api/v1/permissions', async (request) => {
        const query = request.query as { filter?: string | undefined };
        return deps.operations.permissionsView(query.filter);
      });
    }
  });
}

function auditOpsModule(): OperatorConsoleModule {
  return dataModule({
    id: 'audit-ops',
    title: 'Audit & Ops',
    description: 'Recent audit events, outbox state, retries, and operational command surfaces.',
    navOrder: 120,
    apiPath: '/api/v1/audit',
    renderer: 'auditOps',
    navGroup: NAV_GROUPS.operationsData,
    permissions: ['operator_console.read', 'audit.inspect', 'ops.inspect'],
    actions: [
      ...operatorConsoleActionsForDomain('audit'),
      ...operatorConsoleActionsForDomain('outbox')
    ],
    register(server, deps) {
      server.get('/api/v1/audit', async (request) => {
        const query = request.query as { action?: string | undefined; limit?: string | undefined };
        return deps.operations.auditRecent({ action: query.action, limit: parseOptionalInt(query.limit) });
      });
      server.get('/api/v1/outbox', async (request) => {
        const query = request.query as { status?: string | undefined; limit?: string | undefined };
        return deps.operations.outbox({
          status: parseOutboxStatus(query.status),
          limit: parseOptionalInt(query.limit)
        });
      });
    }
  });
}

function chatArchiveModule(): OperatorConsoleModule {
  return dataModule({
    id: 'chat-archive',
    title: 'Chat Archive',
    description: 'DB-backed chat archive policy and archived message search.',
    navOrder: 130,
    apiPath: '/api/v1/chat/search',
    renderer: 'chatArchive',
    navGroup: NAV_GROUPS.operationsData,
    permissions: ['operator_console.read', 'chat.archive.search'],
    register(server, deps) {
      server.get('/api/v1/chat/search', async (request) => {
        const query = request.query as {
          q?: string | undefined;
          chatId?: string | undefined;
          authorWid?: string | undefined;
          limit?: string | undefined;
        };
        return deps.operations.chatSearch({
          query: query.q,
          chatId: query.chatId,
          authorWid: query.authorWid,
          limit: parseOptionalInt(query.limit)
        });
      });
      server.get('/api/v1/chat/archive-policy', async () => deps.operations.chatArchivePolicy());
      server.post('/api/v1/chat/archive-policy', async (request) => deps.operations.setChatArchivePolicy(request.body ?? {}));
    }
  });
}

function commandParityModule(): OperatorConsoleModule {
  return dataModule({
    id: 'command-parity',
    title: 'Command Parity',
    description: 'Parity dashboard for registered bot-admin commands and dedicated console/action coverage.',
    navOrder: 140,
    apiPath: '/api/v1/commands',
    renderer: 'commandParity',
    navGroup: NAV_GROUPS.operationsData,
    actions: [
      ...operatorConsoleActionsForDomain('owners'),
      ...operatorConsoleActionsForDomain('subowners'),
      ...operatorConsoleActionsForDomain('accounts')
    ],
    register(server, deps) {
      server.get('/api/v1/commands', async () => deps.operations.commandInventory());
    }
  });
}

function advancedCatalogModule(): OperatorConsoleModule {
  return catalogPageModule({
    id: 'advanced-catalog',
    title: 'Advanced Catalog',
    description: 'Searchable raw control/action catalog, advanced JSON fallbacks, and internal classifications.',
    navOrder: 150,
    renderer: 'advancedCatalog',
    navGroup: NAV_GROUPS.operationsData
  });
}

function databaseModule(): OperatorConsoleModule {
  return dataModule({
    id: 'database',
    title: 'Database',
    description: 'Database connectivity and migration readiness.',
    navOrder: 15,
    apiPath: '/api/v1/database',
    renderer: 'database',
    permissions: ['operator_console.read'],
    register(server, deps) {
      server.get('/api/v1/database', async () => deps.operations.databaseStatus());
    }
  });
}

function overviewModule(): OperatorConsoleModule {
  return {
    manifest: {
      id: 'overview',
      title: 'Overview',
      description: 'Health, workload, and operational state at a glance.',
      navOrder: 10,
      permissions: ['operator_console.read'],
      pages: [{
        id: 'overview',
        title: 'Overview',
        navLabel: 'Overview',
        description: 'Health, workload, and operational state at a glance.',
        path: '#overview',
        apiPath: '/api/v1/overview',
        renderer: 'overview',
        order: 10,
        mutation: 'none'
      }]
    },
    registerRoutes(server, deps) {
      server.get('/api/v1/overview', async () => {
        const [overview, state] = await Promise.all([
          deps.operations.overview(),
          deps.profiles.launcherState()
        ]);
        return {
          ...overview,
          profiles: {
            total: state.profiles.length,
            running: state.profiles.filter((profile) => profile.bot.running).length,
            whatsappRuntimeEnabled: state.profiles.filter((profile) => profile.settings.enableWhatsappRuntime).length
          }
        };
      });
    }
  };
}

function profilesModule(): OperatorConsoleModule {
  return {
    manifest: {
      id: 'profiles',
      title: 'Container Runtime',
      description: 'Backend alias for Docker Compose bot runtime configuration.',
      navOrder: 20,
      permissions: ['operator_console.read', 'bot.runtime.manage'],
      pages: [{
        id: 'profiles',
        title: 'Container Runtime',
        navLabel: 'Container Runtime',
        description: 'Backend alias for Docker Compose bot runtime configuration.',
        path: '#profiles',
        apiPath: '/api/v1/profiles',
        renderer: 'profiles',
        order: 20,
        mutation: 'durable',
        dangerous: true,
        permission: 'bot.runtime.manage'
      }]
    },
    registerRoutes(server, deps) {
      server.get('/api/v1/profiles', async () => deps.profiles.launcherState());
      server.post('/api/v1/profiles', async (request) => {
        await deps.profiles.createProfile(request.body);
        return deps.profiles.launcherState();
      });
      server.get('/api/v1/profiles/:envFile', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        return deps.profiles.profileState(decodeURIComponent(envFile));
      });
      server.post('/api/v1/profiles/:envFile/settings', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        await deps.profiles.saveSettings(decodeURIComponent(envFile), request.body);
        return deps.profiles.profileState(decodeURIComponent(envFile));
      });
      server.post('/api/v1/profiles/:envFile/start', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        const body = profileActionBodySchema.parse(request.body ?? {});
        await deps.profiles.startBot(decodeURIComponent(envFile), body.settings);
        return deps.profiles.profileState(decodeURIComponent(envFile));
      });
      server.post('/api/v1/profiles/:envFile/stop', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        await deps.profiles.stopBot(decodeURIComponent(envFile));
        return deps.profiles.profileState(decodeURIComponent(envFile));
      });
      server.get('/api/v1/profiles/:envFile/logs', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        const state = await deps.profiles.profileState(decodeURIComponent(envFile));
        return { envFile: state.envFile, logs: state.logs, logPath: state.logPath };
      });
    }
  };
}

function remoteAccessModule(): OperatorConsoleModule {
  return {
    manifest: {
      id: 'remote-access',
      title: 'Bootstrap & Recovery',
      description: 'Backend alias for recovery console bootstrap settings.',
      navOrder: 25,
      permissions: ['operator_console.read', 'bot.runtime.manage'],
      pages: [{
        id: 'remote-access',
        title: 'Bootstrap & Recovery',
        navLabel: 'Bootstrap & Recovery',
        description: 'Backend alias for recovery console bootstrap settings.',
        path: '#remote-access',
        apiPath: '/api/v1/remote-access',
        renderer: 'remoteAccess',
        order: 25,
        mutation: 'durable',
        dangerous: true,
        permission: 'bot.runtime.manage'
      }]
    },
    registerRoutes(server, deps) {
      server.get('/api/v1/remote-access', async () => deps.profiles.remoteAccessSettings());
      server.post('/api/v1/remote-access', async (request) => deps.profiles.saveRemoteAccessSettings(request.body));
    }
  };
}

function groupsModule(): OperatorConsoleModule {
  return dataModule({
    id: 'groups',
    title: 'Groups',
    description: 'Managed group inventory and latest capability snapshots.',
    navOrder: 30,
    apiPath: '/api/v1/groups',
    renderer: 'groups',
    actions: operatorConsoleActionsForDomain('groups'),
    register(server, deps) {
      server.get('/api/v1/groups', async (request) => {
        const query = request.query as { filter?: string | undefined };
        return deps.operations.groupsList(query.filter);
      });
    }
  });
}

function scopesModule(): OperatorConsoleModule {
  return {
    manifest: {
      id: 'scopes',
      title: 'Scopes',
      description: 'Scope hierarchy used by plugins, permissions, and language settings.',
      navOrder: 40,
      permissions: ['operator_console.read'],
      actions: operatorConsoleActionsForDomain('scopes'),
      pages: [{
        id: 'scopes',
        title: 'Scopes',
        navLabel: 'Scopes',
        description: 'Scope hierarchy used by plugins, permissions, and language settings.',
        path: '#scopes',
        apiPath: '/api/v1/scopes',
        renderer: 'scopes',
        order: 40,
        mutation: 'none'
      }]
    },
    registerRoutes(server, deps) {
      server.get('/api/v1/scopes', async () => deps.operations.scopesDump());
      server.get('/api/v1/scopes/tree', async (request) => {
        const query = request.query as { rootScopeId?: string | undefined };
        return deps.operations.scopeTree(query.rootScopeId);
      });
    }
  };
}

function pluginsModule(): OperatorConsoleModule {
  return {
    manifest: {
      id: 'plugins',
      title: 'Plugins',
      description: 'Plugin catalog acquisition and installed-plugin management.',
      navOrder: 90,
      permissions: ['operator_console.read', 'plugin.inspect', 'plugin.install', 'plugin.update', 'plugin.remove', 'plugin.trust', 'plugin.enable', 'plugin.configure'],
      actions: operatorConsoleActionsForDomain('plugins'),
      pages: [
        {
          id: 'plugin-catalog',
          title: 'Plugin Catalog',
          navLabel: 'Plugin Catalog',
          description: 'Discover, inspect, install, update, and manage plugin registry sources.',
          path: '#plugin-catalog',
          apiPath: '/api/v1/plugin-store',
          renderer: 'pluginCatalog',
          order: 90,
          navGroup: NAV_GROUPS.plugins,
          mutation: 'durable',
          permission: 'plugin.inspect'
        },
        {
          id: 'plugin-management',
          title: 'Plugin Management',
          navLabel: 'Plugin Management',
          description: 'Manage installed plugin packages, scope enablement, and per-plugin configuration.',
          path: '#plugin-management',
          apiPath: '/api/v1/plugin-store',
          renderer: 'pluginManagement',
          order: 91,
          navGroup: NAV_GROUPS.plugins,
          mutation: 'durable',
          dangerous: true,
          permission: 'plugin.inspect'
        }
      ]
    },
    registerRoutes(server, deps) {
      server.get('/api/v1/plugin-store', async () => deps.operations.pluginStoreOverview());
      server.get('/api/v1/plugin-store/registries', async () => deps.operations.pluginRegistrySources());
      server.post('/api/v1/plugin-store/registries', async (request) =>
        deps.operations.addPluginRegistrySource(pluginRegistryCreateSchema.parse(request.body))
      );
      server.patch('/api/v1/plugin-store/registries/:id', async (request) => {
        const { id } = pluginRegistryParamSchema.parse(request.params);
        return deps.operations.updatePluginRegistrySource(id, pluginRegistryUpdateSchema.parse(request.body));
      });
      server.delete('/api/v1/plugin-store/registries/:id', async (request) => {
        const { id } = pluginRegistryParamSchema.parse(request.params);
        return deps.operations.deletePluginRegistrySource(id);
      });
      server.post('/api/v1/plugin-store/registries/:id/check', async (request) => {
        const { id } = pluginRegistryParamSchema.parse(request.params);
        return deps.operations.checkPluginRegistrySource(id);
      });
      server.get('/api/v1/plugin-store/:pluginId', async (request) => {
        const { pluginId } = pluginIdParamSchema.parse(request.params);
        return deps.operations.pluginStoreDetail(pluginId);
      });

      server.post('/api/v1/plugins/install', async (request) =>
        deps.operations.installPlugin(pluginIdBodySchema.parse(request.body))
      );
      server.post('/api/v1/plugins/update', async (request) =>
        deps.operations.updatePlugin(pluginIdBodySchema.parse(request.body))
      );
      server.post('/api/v1/plugins/remove', async (request) =>
        deps.operations.removePlugin(pluginRemoveBodySchema.parse(request.body))
      );
      server.post('/api/v1/plugins/verify', async (request) =>
        deps.operations.verifyPlugin(z.object({ pluginId: z.string().min(1) }).parse(request.body))
      );
      server.post('/api/v1/plugins/trust', async (request) =>
        deps.operations.trustPlugin(pluginTrustBodySchema.parse(request.body))
      );
      server.post('/api/v1/plugins/sideload', async (request) =>
        deps.operations.sideloadPlugin(pluginSideloadBodySchema.parse(request.body))
      );
      server.post('/api/v1/plugins/scopes/enable', async (request) =>
        deps.operations.enablePluginScope(pluginScopeBodySchema.parse(request.body))
      );
      server.post('/api/v1/plugins/scopes/disable', async (request) =>
        deps.operations.disablePluginScope(pluginScopeBodySchema.parse(request.body))
      );
      server.post('/api/v1/plugins/scopes/config', async (request) =>
        deps.operations.configurePluginScope(pluginScopeConfigBodySchema.parse(request.body))
      );
    }
  };
}

function permissionsModule(): OperatorConsoleModule {
  return dataModule({
    id: 'permissions',
    title: 'Permissions',
    description: 'Roles, assignments, overrides, and access control inventory.',
    navOrder: 60,
    apiPath: '/api/v1/permissions',
    renderer: 'permissions',
    permissions: ['operator_console.read', 'permission.inspect'],
    actions: operatorConsoleActionsForDomain('permissions'),
    register(server, deps) {
      server.get('/api/v1/permissions', async (request) => {
        const query = request.query as { filter?: string | undefined };
        return deps.operations.permissionsView(query.filter);
      });
    }
  });
}

function auditModule(): OperatorConsoleModule {
  return dataModule({
    id: 'audit',
    title: 'Audit',
    description: 'Recent administrative and dangerous action audit trail.',
    navOrder: 70,
    apiPath: '/api/v1/audit',
    renderer: 'audit',
    permissions: ['operator_console.read', 'audit.inspect'],
    actions: operatorConsoleActionsForDomain('audit'),
    register(server, deps) {
      server.get('/api/v1/audit', async (request) => {
        const query = request.query as { action?: string | undefined; limit?: string | undefined };
        return deps.operations.auditRecent({ action: query.action, limit: parseOptionalInt(query.limit) });
      });
    }
  });
}

function outboxModule(): OperatorConsoleModule {
  return dataModule({
    id: 'outbox',
    title: 'Outbox',
    description: 'Queued, sent, retrying, and failed outbound messages.',
    navOrder: 80,
    apiPath: '/api/v1/outbox',
    renderer: 'outbox',
    permissions: ['operator_console.read', 'ops.inspect'],
    actions: operatorConsoleActionsForDomain('outbox'),
    register(server, deps) {
      server.get('/api/v1/outbox', async (request) => {
        const query = request.query as { status?: string | undefined; limit?: string | undefined };
        return deps.operations.outbox({
          status: parseOutboxStatus(query.status),
          limit: parseOptionalInt(query.limit)
        });
      });
    }
  });
}

function settingsModule(): OperatorConsoleModule {
  return dataModule({
    id: 'settings',
    title: 'Runtime Policy',
    description: 'Backend alias for DB-backed runtime policy and bot settings.',
    navOrder: 90,
    apiPath: '/api/v1/settings',
    renderer: 'settings',
    register(server, deps) {
      server.get('/api/v1/settings', async () => deps.operations.botSettings());
    }
  });
}

function languageModule(): OperatorConsoleModule {
  return dataModule({
    id: 'language',
    title: 'Language',
    description: 'Installed language packs and locale scopes.',
    navOrder: 110,
    apiPath: '/api/v1/language-packs',
    renderer: 'language',
    navGroup: NAV_GROUPS.policyGovernance,
    actions: operatorConsoleActionsForDomain('language'),
    register(server, deps) {
      server.get('/api/v1/language-packs/control-panel', async () => deps.operations.languagePackControlPanel());
      server.get('/api/v1/language-packs/sources', async () => deps.operations.languagePackSources());
      server.get('/api/v1/language-packs', async () => deps.operations.languagePacks());
    }
  });
}

function commandsModule(): OperatorConsoleModule {
  return dataModule({
    id: 'commands',
    title: 'Command Parity',
    description: 'Backend alias for command parity metadata generated from the bot router.',
    navOrder: 110,
    apiPath: '/api/v1/commands',
    renderer: 'commands',
    actions: [
      ...operatorConsoleActionsForDomain('owners'),
      ...operatorConsoleActionsForDomain('subowners'),
      ...operatorConsoleActionsForDomain('accounts')
    ],
    register(server, deps) {
      server.get('/api/v1/commands', async () => deps.operations.commandInventory());
    }
  });
}

function chatModule(): OperatorConsoleModule {
  return dataModule({
    id: 'chat',
    title: 'Chat Archive',
    description: 'Backend alias for archived message search and policy.',
    navOrder: 120,
    apiPath: '/api/v1/chat/search',
    renderer: 'chat',
    permissions: ['operator_console.read', 'chat.archive.search'],
    register(server, deps) {
      server.get('/api/v1/chat/search', async (request) => {
        const query = request.query as {
          q?: string | undefined;
          chatId?: string | undefined;
          authorWid?: string | undefined;
          limit?: string | undefined;
        };
        return deps.operations.chatSearch({
          query: query.q,
          chatId: query.chatId,
          authorWid: query.authorWid,
          limit: parseOptionalInt(query.limit)
        });
      });
      server.get('/api/v1/chat/archive-policy', async () => deps.operations.chatArchivePolicy());
      server.post('/api/v1/chat/archive-policy', async (request) => deps.operations.setChatArchivePolicy(request.body ?? {}));
    }
  });
}

function catalogPageModule(input: {
  id: string;
  title: string;
  description: string;
  navOrder: number;
  renderer: OperatorConsoleModule['manifest']['pages'][number]['renderer'];
  navGroup?: OperatorConsoleNavGroup | undefined;
}): OperatorConsoleModule {
  return dataModule({
    id: input.id,
    title: input.title,
    description: input.description,
    navOrder: input.navOrder,
    apiPath: '/api/v1/operator-console/catalog',
    renderer: input.renderer,
    navGroup: input.navGroup,
    permissions: ['operator_console.read'],
    register() {}
  });
}

function dataModule(input: {
  id: string;
  title: string;
  description: string;
  navOrder: number;
  apiPath: string;
  renderer: OperatorConsoleModule['manifest']['pages'][number]['renderer'];
  navGroup?: OperatorConsoleNavGroup | undefined;
  navParentId?: string | undefined;
  permissions?: string[] | undefined;
  register: OperatorConsoleModule['registerRoutes'];
  actions?: OperatorConsoleModule['manifest']['actions'] | undefined;
}): OperatorConsoleModule {
  return {
    manifest: {
      id: input.id,
      title: input.title,
      description: input.description,
      navOrder: input.navOrder,
      permissions: input.permissions ?? ['operator_console.read'],
      ...(input.actions ? { actions: input.actions } : {}),
      pages: [{
        id: input.id,
        title: input.title,
        navLabel: input.title,
        description: input.description,
        path: `#${input.id}`,
        apiPath: input.apiPath,
        renderer: input.renderer,
        order: input.navOrder,
        ...(input.navGroup ? { navGroup: input.navGroup } : {}),
        ...(input.navParentId ? { navParentId: input.navParentId } : {}),
        mutation: 'none'
      }]
    },
    registerRoutes: input.register
  };
}

function parseOptionalInt(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) ? parsed : undefined;
}

function parseOutboxStatus(value: string | undefined): OutboxStatus | undefined {
  const normalized = value?.trim().toUpperCase();
  if (!normalized) {
    return undefined;
  }
  return Object.values(OutboxStatus).find((status) => status === normalized);
}
