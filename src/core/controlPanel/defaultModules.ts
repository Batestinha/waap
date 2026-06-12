import { z } from 'zod';
import { OutboxStatus } from '@prisma/client';
import type { ControlPanelModule } from './moduleRegistry';

const envFileParamsSchema = z.object({
  envFile: z.string().min(1)
});

const instanceActionBodySchema = z.object({
  settings: z.unknown().optional()
});

export function createDefaultControlPanelModules(): ControlPanelModule[] {
  return [
    overviewModule(),
    databaseModule(),
    instancesModule(),
    remoteAccessModule(),
    groupsModule(),
    scopesModule(),
    pluginsModule(),
    permissionsModule(),
    auditModule(),
    outboxModule(),
    settingsModule(),
    languageModule(),
    commandsModule(),
    chatModule()
  ];
}

function databaseModule(): ControlPanelModule {
  return readOnlyModule({
    id: 'database',
    title: 'Database',
    description: 'Database connectivity and migration readiness.',
    navOrder: 15,
    apiPath: '/api/v1/database',
    renderer: 'database',
    permissions: ['panel.read'],
    register(server, deps) {
      server.get('/api/v1/database', async () => deps.operations.databaseStatus());
    }
  });
}

function overviewModule(): ControlPanelModule {
  return {
    manifest: {
      id: 'overview',
      title: 'Overview',
      description: 'Health, workload, and operational state at a glance.',
      navOrder: 10,
      permissions: ['panel.read'],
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
          deps.instances.launcherState()
        ]);
        return {
          ...overview,
          instances: {
            total: state.instances.length,
            running: state.instances.filter((instance) => instance.bot.running).length,
            whatsappRuntimeEnabled: state.instances.filter((instance) => instance.settings.enableWhatsappRuntime).length
          }
        };
      });
    }
  };
}

function instancesModule(): ControlPanelModule {
  return {
    manifest: {
      id: 'instances',
      title: 'Instances',
      description: 'Create, configure, start, stop, and inspect bot processes.',
      navOrder: 20,
      permissions: ['panel.read', 'bot.runtime.manage'],
      pages: [{
        id: 'instances',
        title: 'Instances',
        navLabel: 'Instances',
        description: 'Create, configure, start, stop, and inspect bot processes.',
        path: '#instances',
        apiPath: '/api/v1/instances',
        renderer: 'instances',
        order: 20,
        mutation: 'durable',
        dangerous: true,
        permission: 'bot.runtime.manage'
      }]
    },
    registerRoutes(server, deps) {
      server.get('/api/v1/instances', async () => deps.instances.launcherState());
      server.post('/api/v1/instances', async (request) => {
        deps.instances.createInstance(request.body);
        return deps.instances.launcherState();
      });
      server.get('/api/v1/instances/:envFile', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        return deps.instances.instanceState(decodeURIComponent(envFile));
      });
      server.post('/api/v1/instances/:envFile/settings', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        deps.instances.saveSettings(decodeURIComponent(envFile), request.body);
        return deps.instances.instanceState(decodeURIComponent(envFile));
      });
      server.post('/api/v1/instances/:envFile/start', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        const body = instanceActionBodySchema.parse(request.body ?? {});
        await deps.instances.startBot(decodeURIComponent(envFile), body.settings);
        return deps.instances.instanceState(decodeURIComponent(envFile));
      });
      server.post('/api/v1/instances/:envFile/stop', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        await deps.instances.stopBot(decodeURIComponent(envFile));
        return deps.instances.instanceState(decodeURIComponent(envFile));
      });
      server.get('/api/v1/instances/:envFile/logs', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        const state = await deps.instances.instanceState(decodeURIComponent(envFile));
        return { envFile: state.envFile, logs: state.logs, logPath: state.logPath };
      });
    }
  };
}

function remoteAccessModule(): ControlPanelModule {
  return {
    manifest: {
      id: 'remote-access',
      title: 'Remote Access',
      description: 'Local, Tailscale, and private-network access settings for this control surface.',
      navOrder: 25,
      permissions: ['panel.read', 'bot.runtime.manage'],
      pages: [{
        id: 'remote-access',
        title: 'Remote Access',
        navLabel: 'Remote Access',
        description: 'Local, Tailscale, and private-network access settings for this control surface.',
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
      server.get('/api/v1/remote-access', async () => deps.instances.remoteAccessSettings());
      server.post('/api/v1/remote-access', async (request) => deps.instances.saveRemoteAccessSettings(request.body));
    }
  };
}

function groupsModule(): ControlPanelModule {
  return readOnlyModule({
    id: 'groups',
    title: 'Groups',
    description: 'Managed group inventory and latest capability snapshots.',
    navOrder: 30,
    apiPath: '/api/v1/groups',
    renderer: 'groups',
    register(server, deps) {
      server.get('/api/v1/groups', async (request) => {
        const query = request.query as { filter?: string | undefined };
        return deps.operations.groupsList(query.filter);
      });
    }
  });
}

function scopesModule(): ControlPanelModule {
  return {
    manifest: {
      id: 'scopes',
      title: 'Scopes',
      description: 'Scope hierarchy used by plugins, permissions, and language settings.',
      navOrder: 40,
      permissions: ['panel.read'],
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
      server.get('/api/v1/scopes', async () => deps.operations.scopesList());
      server.get('/api/v1/scopes/tree', async (request) => {
        const query = request.query as { rootScopeId?: string | undefined };
        return deps.operations.scopeTree(query.rootScopeId);
      });
    }
  };
}

function pluginsModule(): ControlPanelModule {
  return readOnlyModule({
    id: 'plugins',
    title: 'Plugins',
    description: 'Package lifecycle, trust, and scope enablement state.',
    navOrder: 50,
    apiPath: '/api/v1/plugins',
    renderer: 'plugins',
    permissions: ['panel.read', 'plugin.inspect'],
    register(server, deps) {
      server.get('/api/v1/plugins', async (request) => {
        const query = request.query as { scopeId?: string | undefined };
        return deps.operations.pluginsList(query.scopeId);
      });
    }
  });
}

function permissionsModule(): ControlPanelModule {
  return readOnlyModule({
    id: 'permissions',
    title: 'Permissions',
    description: 'Roles, assignments, overrides, and access control inventory.',
    navOrder: 60,
    apiPath: '/api/v1/permissions',
    renderer: 'permissions',
    permissions: ['panel.read', 'permission.inspect'],
    register(server, deps) {
      server.get('/api/v1/permissions', async (request) => {
        const query = request.query as { filter?: string | undefined };
        return deps.operations.permissionsView(query.filter);
      });
    }
  });
}

function auditModule(): ControlPanelModule {
  return readOnlyModule({
    id: 'audit',
    title: 'Audit',
    description: 'Recent administrative and dangerous action audit trail.',
    navOrder: 70,
    apiPath: '/api/v1/audit',
    renderer: 'audit',
    permissions: ['panel.read', 'audit.inspect'],
    register(server, deps) {
      server.get('/api/v1/audit', async (request) => {
        const query = request.query as { action?: string | undefined; limit?: string | undefined };
        return deps.operations.auditRecent({ action: query.action, limit: parseOptionalInt(query.limit) });
      });
    }
  });
}

function outboxModule(): ControlPanelModule {
  return readOnlyModule({
    id: 'outbox',
    title: 'Outbox',
    description: 'Queued, sent, retrying, and failed outbound messages.',
    navOrder: 80,
    apiPath: '/api/v1/outbox',
    renderer: 'outbox',
    permissions: ['panel.read', 'ops.inspect'],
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

function settingsModule(): ControlPanelModule {
  return readOnlyModule({
    id: 'settings',
    title: 'Settings',
    description: 'Durable bot-wide settings stored in the database.',
    navOrder: 90,
    apiPath: '/api/v1/settings',
    renderer: 'settings',
    register(server, deps) {
      server.get('/api/v1/settings', async () => deps.operations.botSettings());
    }
  });
}

function languageModule(): ControlPanelModule {
  return readOnlyModule({
    id: 'language',
    title: 'Language',
    description: 'Installed language packs and locale scopes.',
    navOrder: 100,
    apiPath: '/api/v1/language-packs',
    renderer: 'language',
    register(server, deps) {
      server.get('/api/v1/language-packs', async () => deps.operations.languagePacks());
    }
  });
}

function commandsModule(): ControlPanelModule {
  return readOnlyModule({
    id: 'commands',
    title: 'Commands',
    description: 'Runtime command metadata generated from the bot router.',
    navOrder: 110,
    apiPath: '/api/v1/commands',
    renderer: 'commands',
    register(server, deps) {
      server.get('/api/v1/commands', async () => deps.operations.commandInventory());
    }
  });
}

function chatModule(): ControlPanelModule {
  return readOnlyModule({
    id: 'chat',
    title: 'Chat Search',
    description: 'Search archived message text when chat archive is enabled.',
    navOrder: 120,
    apiPath: '/api/v1/chat/search',
    renderer: 'chat',
    permissions: ['panel.read', 'chat.archive.search'],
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
    }
  });
}

function readOnlyModule(input: {
  id: string;
  title: string;
  description: string;
  navOrder: number;
  apiPath: string;
  renderer: ControlPanelModule['manifest']['pages'][number]['renderer'];
  permissions?: string[] | undefined;
  register: ControlPanelModule['registerRoutes'];
}): ControlPanelModule {
  return {
    manifest: {
      id: input.id,
      title: input.title,
      description: input.description,
      navOrder: input.navOrder,
      permissions: input.permissions ?? ['panel.read'],
      pages: [{
        id: input.id,
        title: input.title,
        navLabel: input.title,
        description: input.description,
        path: `#${input.id}`,
        apiPath: input.apiPath,
        renderer: input.renderer,
        order: input.navOrder,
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
