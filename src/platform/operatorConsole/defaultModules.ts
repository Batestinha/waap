import { z } from 'zod';
import { OutboxStatus } from '@prisma/client';
import type { OperatorConsoleModule } from './moduleRegistry';
import type { OperatorConsoleActionDescriptor, OperatorConsoleNavGroup, OperatorConsoleNavSection } from './types';
import { operatorConsoleActionsForDomain } from './actionDefinitions';
import { dockerLifecycleActions } from './controlCatalog/builtinActions';
import type { ActionDescriptor } from './controlCatalog/types';
import { ASSISTANT_MODEL_PROVIDERS, testAssistantModelProvider } from '../nlAssistant';

const envFileParamsSchema = z.object({
  envFile: z.string().min(1)
});

const transportProviderParamsSchema = envFileParamsSchema.extend({
  providerId: z.string().trim().min(1)
});

const sessionIdParamsSchema = z.object({
  sessionId: z.string().min(1)
});

const whatsAppAccountIdParamsSchema = z.object({
  whatsAppAccountId: z.string().trim().min(1)
});

const createWhatsAppAccountBodySchema = z.object({
  phoneNumber: z.string().trim().min(1),
  displayName: z.string().trim().optional()
});

const runtimeActionBodySchema = z.object({
  settings: z.unknown().optional()
});

const transportPairingCodeBodySchema = z.object({
  phoneNumber: z.string().trim().optional(),
  whatsAppAccountId: z.string().trim().min(1).optional(),
  showNotification: z.boolean().optional()
});

const transportUnpairBodySchema = z.object({
  confirm: z.boolean().optional()
});

const providerMethodWorkItemBodySchema = z.object({
  providerId: z.string().trim().min(1),
  upstreamMethod: z.string().trim().min(1),
  whatsAppAccountId: z.string().trim().min(1).optional()
});

const runtimeContextBindingIdsSchema = z.object({
  runtimeBindingIds: z.array(z.string().trim().min(1)).min(1).max(50)
});

const runtimeContextLifecycleBodySchema = runtimeContextBindingIdsSchema.extend({
  action: z.enum(['start', 'stop', 'restart'])
});

const runtimeBindingQuerySchema = z.object({
  runtimeBindingId: z.string().trim().min(1)
});

function firstQueryValue(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : value;
}

const optionalRuntimeBindingQuerySchema = z.object({
  runtimeBindingId: z.string().trim().min(1).optional()
});

const runtimeNamesBodySchema = z.object({
  whatsAppSessionDisplayName: z.string().trim().nullable().optional(),
  runtimeBindingDisplayName: z.string().trim().nullable().optional(),
  whatsAppAccountDisplayName: z.string().trim().nullable().optional()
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
  force: z.boolean().optional().default(false),
  purgeData: z.boolean().optional().default(false)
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
  scopeId: z.string().min(1),
  runtimeBindingId: z.string().trim().min(1)
});

const pluginScopeConfigBodySchema = pluginScopeBodySchema.extend({
  config: z.unknown().default({})
});

const eventCalendarScopeParamsSchema = z.object({
  scopeId: z.string().trim().min(1),
  calendarId: z.string().trim().min(1)
});
const eventCalendarScopeContextSchema = eventCalendarScopeParamsSchema.merge(runtimeBindingQuerySchema);
const eventProfileOptionsScopeParamsSchema = z.object({
  scopeId: z.string().trim().min(1)
});
const eventProfileOptionsScopeContextSchema = eventProfileOptionsScopeParamsSchema.merge(runtimeBindingQuerySchema);
const eventAdoptionScopeContextSchema = eventProfileOptionsScopeParamsSchema.merge(runtimeBindingQuerySchema).extend({
  profileId: z.preprocess(firstQueryValue, z.string().trim().min(1))
});
const sendGroupHistoryScopeParamsSchema = z.object({
  scopeId: z.string().trim().min(1)
});
const sendGroupHistoryScopeContextSchema = sendGroupHistoryScopeParamsSchema.merge(runtimeBindingQuerySchema);

const assistantProviderTestSchema = z.object({
  provider: z.enum(ASSISTANT_MODEL_PROVIDERS),
  endpoint: z.string().url().optional()
});

const NAV_GROUPS = {
  operatorConsole: { id: 'operator-console', label: 'Operator Console', order: 10, icon: 'runtime' },
  platform: { id: 'platform', label: 'Platform', order: 20, icon: 'whatsapp' },
  plugins: { id: 'plugins', label: 'Plugins', order: 30, icon: 'plugins' },
  bot: { id: 'bot', label: 'Bot', order: 40, icon: 'bot' },
  policyGovernance: { id: 'policy-governance', label: 'Policy & Governance', order: 45, icon: 'database' }
} satisfies Record<string, OperatorConsoleNavGroup>;

const NAV_SECTIONS = {
  people: { id: 'people', label: 'People', order: 20, icon: 'whatsapp' },
  developerTools: { id: 'developer-tools', label: 'Developer Tools', order: 90, icon: 'developer' }
} satisfies Record<string, OperatorConsoleNavSection>;

function fallbackPagePath(id: string): string {
  return `/pages/${encodeURIComponent(id)}`;
}

function dockerLifecycleManifestActions(): OperatorConsoleActionDescriptor[] {
  return dockerLifecycleActions.map((action) => actionDescriptorFromCatalogAction(action));
}

function actionDescriptorFromCatalogAction(action: ActionDescriptor): OperatorConsoleActionDescriptor {
  return {
    id: action.id,
    title: action.label,
    description: action.description,
    domain: action.domain,
    apiPath: `/api/v1/operator-console/actions/${action.id}`,
    method: 'POST',
    commands: action.composeCommand ? [`docker compose ${action.composeCommand.join(' ')}`] : action.relatedCommandIds,
    mutation: action.id === 'compose.logs' || action.id === 'compose.dependencies.check' ? 'none' : 'durable',
    dangerous: action.dangerous,
    permission: action.permission,
    runtime: 'docker-compose',
    status: 'implemented',
    requiresReauth: action.requiresReauth,
    confirmation: action.confirmation
      ? {
          required: action.confirmation.required,
          phrase: action.confirmation.phrase
        }
      : undefined
  };
}

export function createDefaultOperatorConsoleModules(): OperatorConsoleModule[] {
  return [
    overviewModule(),
    databaseModule(),
    platformSettingsModule(),
    containerRuntimeModule(),
    runtimePolicyModule(),
    whatsAppAccountsRuntimesModule(),
    whatsAppWebModule(),
    providersModule(),
    groupsModule(),
    scopesModule(),
    accessPermissionsModule(),
    pluginsModule(),
    auditOpsModule(),
    commandParityModule(),
    advancedCatalogModule()
  ];
}

function platformSettingsModule(): OperatorConsoleModule {
  const pages = [
    {
      id: 'operator-console-settings',
      title: 'Operator Console Settings',
      description: 'Operator-console host, port, auth, origin, and boot settings.',
      path: '/runtime/console',
      order: 20,
      controlFilter: {
        sections: ['Operator Console Settings'],
        ids: ['botSetting.operatorConsole.startOnBoot']
      }
    },
    {
      id: 'platform-remote-access',
      title: 'Remote Access',
      description: 'Remote operator-console access and private Tailscale exposure.',
      path: '/runtime/remote-access',
      order: 21,
      navParentId: 'operator-console-settings',
      renderer: 'remoteAccess' as const
    },
    {
      id: 'platform-language',
      title: 'Language',
      description: 'Platform language pack installation, generation, and default locale.',
      path: '/runtime/language',
      order: 22,
      renderer: 'language' as const
    },
    {
      id: 'model-providers',
      title: 'Model Providers',
      description: 'Encrypted assistant model-provider credentials used by natural-language integrations.',
      path: '/runtime/model-providers',
      order: 22.2,
      controlFilter: { domains: ['model-providers'] }
    },
    {
      id: 'chat-archive',
      title: 'Chat Archive',
      description: 'Browse archived chats, export transcripts, and configure archive capture and access policy.',
      path: '/whatsapp/archive',
      order: 22.5,
      renderer: 'chatArchive' as const,
      refreshIntervalMs: 15000
    },
    {
      id: 'secret-resolution',
      title: 'Secret Resolution',
      description: 'Secret provider and encryption bootstrap settings.',
      path: '/runtime/secrets',
      order: 23,
      controlFilter: { sections: ['Secret Resolution'] }
    },
    {
      id: 'app-bootstrap',
      title: 'App Bootstrap',
      description: 'Application bootstrap environment settings.',
      path: '/runtime/bootstrap',
      order: 24,
      controlFilter: { sections: ['App Bootstrap'] }
    },
    {
      id: 'database-settings',
      title: 'Database Settings',
      description: 'Database and Redis bootstrap settings.',
      path: '/runtime/database-settings',
      order: 25,
      controlFilter: { sections: ['Database Settings'] }
    }
  ];
  return {
    manifest: {
      id: 'platform-settings',
      title: 'Platform Settings',
      description: 'Operator console, private remote access, secret resolution, app bootstrap, and database bootstrap settings.',
      navOrder: 20,
      permissions: ['operator_console.read', 'bot.runtime.manage'],
      actions: [
        ...operatorConsoleActionsForDomain('language'),
        ...operatorConsoleActionsForDomain('chat-archive')
      ],
      pages: pages.map((page) => ({
        id: page.id,
        title: page.title,
        navLabel: page.title,
        description: page.description,
        path: page.path,
        apiPath: page.id === 'chat-archive' ? '/api/v1/chat/archive' : '/api/v1/operator-console/controls',
        renderer: page.renderer ?? 'controls',
        ...(page.controlFilter ? { controlFilter: page.controlFilter } : {}),
        order: page.order,
        navGroup: page.id === 'chat-archive' || page.id === 'platform-language' ? NAV_GROUPS.bot : NAV_GROUPS.operatorConsole,
        ...(page.id === 'chat-archive' ? { navSection: NAV_SECTIONS.people } : {}),
        ...(page.navParentId ? { navParentId: page.navParentId } : {}),
        ...(page.refreshIntervalMs ? { refreshIntervalMs: page.refreshIntervalMs } : {}),
        ...(page.id === 'chat-archive' || page.id === 'platform-language' ? { runtimeContext: 'single-required' as const } : {}),
        mutation: 'none'
      }))
    },
    registerRoutes(server, deps) {
      server.get('/api/v1/platform-settings/remote-access', async () => deps.accountRuntimes.remoteAccessSettings());
      server.post('/api/v1/platform-settings/remote-access', async (request) => deps.accountRuntimes.saveRemoteAccessSettings(request.body));
      server.get('/api/v1/platform-settings/tailscale-access', async () => deps.tailscale.state());
      server.post('/api/v1/platform-settings/tailscale-access/connect', async () => deps.tailscale.connect());
      server.post('/api/v1/platform-settings/tailscale-access/disconnect', async () => deps.tailscale.disconnect());
      server.patch('/api/v1/platform-settings/tailscale-access/start-on-boot', async (request) => {
        const body = tailscaleStartOnBootSchema.parse(request.body ?? {});
        return deps.tailscale.setStartOnBoot(body.enabled);
      });
      server.get('/api/v1/language-packs/control-panel', async (request) => deps.operations.languagePackControlPanel(request.query ?? {}));
      server.get('/api/v1/language-packs/sources', async (request) => deps.operations.languagePackSources(request.query ?? {}));
      server.get('/api/v1/language-packs', async (request) => deps.operations.languagePacks(request.query ?? {}));
      server.get('/api/v1/chat/archive', async (request) => deps.operations.chatArchiveBrowse(request.query as Record<string, unknown>));
      server.delete('/api/v1/chat/archive', async (request) => deps.operations.deleteChatArchive(request.query as Record<string, unknown>));
      server.get('/api/v1/chat/archive-export', async (request, reply) => {
        const document = await deps.operations.chatArchiveExport(request.query as Record<string, string | undefined>);
        reply.header('Content-Disposition', `${document.disposition}; filename="${document.filename}"`);
        reply.type(document.mimeType);
        return reply.send(document.buffer);
      });
      server.get('/api/v1/chat/archive/media/:mediaId/download', async (request, reply) => {
        const document = await deps.operations.chatArchiveMediaDownload({
          ...(request.params as Record<string, unknown>),
          ...(request.query as Record<string, unknown>)
        });
        reply.header('Content-Disposition', `attachment; filename="${document.filename}"`);
        reply.type(document.mimeType);
        return reply.send(document.buffer);
      });
      server.get('/api/v1/chat/archive-policy', async (request) => deps.operations.chatArchivePolicy(request.query ?? {}));
      server.post('/api/v1/chat/archive-policy', async (request) => deps.operations.setChatArchivePolicy(request.body ?? {}));
      server.get('/api/v1/plugins/official.community-events/profiles/:scopeId/options', async (request) =>
        deps.operations.officialEventsProfileOptions(eventProfileOptionsScopeContextSchema.parse({
          ...(request.params as Record<string, unknown>),
          ...(request.query as Record<string, unknown>)
        })));
      server.get('/api/v1/plugins/official.community-events/calendar/:scopeId/:calendarId', async (request) => {
        const context = eventCalendarScopeContextSchema.parse({
          ...(request.params as Record<string, unknown>),
          ...(request.query as Record<string, unknown>)
        });
        const info = await deps.operations.eventsCalendarSubscriptionInfo(context);
        const funnel = await deps.tailscale.calendarFunnelState(info.url);
        return {
          ...info,
          publicUrl: funnel.publicUrl ?? '',
          calendarFunnel: funnel
        };
      });
      server.post('/api/v1/plugins/official.community-events/calendar/:scopeId/:calendarId/funnel', async (request) => {
        const context = eventCalendarScopeContextSchema.parse({
          ...(request.params as Record<string, unknown>),
          ...(request.query as Record<string, unknown>)
        });
        const body = typeof request.body === 'object' && request.body !== null ? request.body as Record<string, unknown> : {};
        const enabled = body.enabled !== false;
        const info = await deps.operations.eventsCalendarSubscriptionInfo(context);
        const funnel = enabled
          ? await deps.tailscale.ensureCalendarFunnel(info.url)
          : await deps.tailscale.disableCalendarFunnel(info.url);
        if (enabled && funnel.configuredNow) {
          await deps.operations.auditOperatorConsoleSystemAction('official.community-events.calendar.funnel.enabled', {
            scopeId: context.scopeId,
            calendarId: context.calendarId,
            runtimeBindingId: context.runtimeBindingId,
            path: funnel.path
          });
        }
        if (!enabled) {
          await deps.operations.auditOperatorConsoleSystemAction('official.community-events.calendar.funnel.disabled', {
            scopeId: context.scopeId,
            calendarId: context.calendarId,
            runtimeBindingId: context.runtimeBindingId,
            path: funnel.path
          });
        }
        return {
          ...info,
          publicUrl: funnel.publicUrl ?? '',
          calendarFunnel: funnel
        };
      });
      server.post('/api/v1/plugins/official.community-events/calendar/:scopeId/:calendarId/publish', async (request) =>
        deps.operations.publishEventsCalendar(eventCalendarScopeContextSchema.parse({
          ...(request.params as Record<string, unknown>),
          ...(request.query as Record<string, unknown>)
        })));
      server.post('/api/v1/plugins/official.community-events/calendar/:scopeId/:calendarId/token', async (request) =>
        deps.operations.rotateEventsCalendarSubscriptionToken(eventCalendarScopeContextSchema.parse({
          ...(request.params as Record<string, unknown>),
          ...(request.query as Record<string, unknown>)
        })));
      server.get('/api/v1/plugins/official.community-events/adoptions/:scopeId/options', async (request) =>
        deps.operations.officialEventsAdoptionOptions(eventAdoptionScopeContextSchema.parse({
          ...(request.params as Record<string, unknown>),
          ...(request.query as Record<string, unknown>)
        })));
      server.post('/api/v1/plugins/official.community-events/adoptions', async (request) =>
        deps.operations.adoptOfficialEvent(request.body ?? {}));
      server.get('/api/v1/plugins/official.community-events/calendar/:runtimeBindingId/:scopeId/:calendarId.ics', async (request, reply) => {
        const document = await deps.operations.eventsCalendarSubscriptionDocument(request.params, request.query);
        reply.header('Content-Disposition', `${document.disposition}; filename="${document.filename}"`);
        reply.type(document.mimeType);
        return reply.send(document.body);
      });
    }
  };
}

function containerRuntimeModule(): OperatorConsoleModule {
  return {
    manifest: {
      id: 'container-runtime',
      title: 'Container Runtime',
      description: 'Docker Compose services, lifecycle actions, migrations, logs, image/build status, and named volumes.',
      navOrder: 30,
      permissions: ['operator_console.read', 'bot.runtime.manage'],
      actions: dockerLifecycleManifestActions(),
      pages: [{
        id: 'container-runtime',
        title: 'Container Runtime',
        navLabel: 'Container Runtime',
        description: 'Docker Compose services, lifecycle actions, migrations, logs, image/build status, and named volumes.',
        path: '/runtime/services',
        apiPath: '/api/v1/container-runtime',
        renderer: 'containerRuntime',
        order: 30,
        navGroup: NAV_GROUPS.platform,
        mutation: 'durable',
        dangerous: true,
        permission: 'bot.runtime.manage',
        runtimeContext: 'internal-multi'
      }]
    },
    registerRoutes(server, deps) {
      server.get('/api/v1/container-runtime', async () => deps.accountRuntimes.containerRuntimeState());
    }
  };
}

function whatsAppWebModule(): OperatorConsoleModule {
  return {
    manifest: {
      id: 'whatsapp-web',
      title: 'WhatsApp Web',
      description: 'Plain WhatsApp Web browser session for live operator verification.',
      navOrder: 37,
      permissions: ['operator_console.read', 'operator_console.whatsapp_web.view'],
      actions: [],
      pages: [{
        id: 'whatsapp-web',
        title: 'WhatsApp Web',
        navLabel: 'WhatsApp Web',
        description: 'Plain WhatsApp Web browser session for live operator verification.',
        path: '/platform/whatsapp-web',
        apiPath: '/api/v1/whatsapp-web/status',
        renderer: 'whatsAppWeb',
        order: 37,
        navGroup: NAV_GROUPS.platform,
        runtimeContext: 'single-required',
        refreshIntervalMs: 15000,
        mutation: 'durable',
        permission: 'operator_console.whatsapp_web.view'
      }]
    },
    registerRoutes(server, deps) {
      server.get('/api/v1/whatsapp-web/status', async (request) => deps.whatsappWeb.status(request.query ?? {}));
      server.get('/api/v1/whatsapp-web/settings', async () => ({ settings: await deps.whatsappWeb.getSettings() }));
      server.patch('/api/v1/whatsapp-web/settings', async (request) => deps.whatsappWeb.updateSettings(request.body ?? {}));
      server.post('/api/v1/whatsapp-web/start', async (request) => deps.whatsappWeb.start(request.body ?? {}, 'manual'));
      server.post('/api/v1/whatsapp-web/stop', async (request) => deps.whatsappWeb.stop(request.body ?? {}, 'manual'));
      server.post('/api/v1/whatsapp-web/reload', async (request) => deps.whatsappWeb.reload(request.body ?? {}));
      server.post('/api/v1/whatsapp-web/control', async (request) => deps.whatsappWeb.setControl(request.body ?? {}));
      server.post('/api/v1/whatsapp-web/input', async (request) => deps.whatsappWeb.dispatchInput(request.body ?? {}));
      server.delete('/api/v1/whatsapp-web/profile', async (request) => deps.whatsappWeb.clearProfile(request.body ?? {}));
      server.get('/api/v1/whatsapp-web/stream', async (request, reply) => deps.whatsappWeb.stream(request, reply));
    }
  };
}

function providersModule(): OperatorConsoleModule {
  return {
    manifest: {
      id: 'providers',
      title: 'Providers',
      description: 'Inspect built-in WhatsApp providers, configure account method policy, and approve adapter wiring work items.',
      navOrder: 38,
      permissions: ['operator_console.read', 'bot.runtime.manage'],
      actions: [],
      pages: [{
        id: 'providers',
        title: 'Providers',
        navLabel: 'Providers',
        description: 'Inspect built-in WhatsApp providers, configure account method policy, and approve adapter wiring work items.',
        path: '/platform/providers',
        apiPath: '/api/v1/providers/method-catalog',
        renderer: 'providers',
        order: 38,
        navGroup: NAV_GROUPS.platform,
        refreshIntervalMs: 30000,
        mutation: 'durable',
        permission: 'bot.runtime.manage'
      }]
    },
    registerRoutes(server, deps) {
      server.get('/api/v1/providers/method-catalog', async () => deps.operations.providerMethodCatalog());
      server.post('/api/v1/providers/work-items', async (request) =>
        deps.operations.createProviderMethodWorkItem(providerMethodWorkItemBodySchema.parse(request.body ?? {}))
      );
      server.get('/api/v1/whatsapp-accounts/:whatsAppAccountId/provider-method-policy', async (request) => {
        const { whatsAppAccountId } = whatsAppAccountIdParamsSchema.parse(request.params);
        return deps.operations.providerMethodPolicy(whatsAppAccountId);
      });
      server.patch('/api/v1/whatsapp-accounts/:whatsAppAccountId/provider-method-policy', async (request) => {
        const { whatsAppAccountId } = whatsAppAccountIdParamsSchema.parse(request.params);
        return deps.operations.saveProviderMethodPolicy(whatsAppAccountId, request.body ?? {});
      });
    }
  };
}

function whatsAppAccountsRuntimesModule(): OperatorConsoleModule {
  const actions = [
    ...operatorConsoleActionsForDomain('container-runtime').filter((action) =>
      action.id === 'compose.bot.start' ||
      action.id === 'compose.bot.stop' ||
      action.id === 'compose.bot.restart'
    ),
  ];
  return {
    manifest: {
      id: 'whatsapp-accounts-runtimes',
      title: 'Bots and WhatsApp Accounts',
      description: 'Manage linked WhatsApp accounts and bot runtimes.',
      navOrder: 35,
      permissions: ['operator_console.read', 'bot.runtime.manage'],
      actions,
      pages: [
        {
          id: 'whatsapp-sessions',
          title: 'WhatsApp Accounts',
          navLabel: 'WhatsApp Accounts',
          description: 'Link WhatsApp accounts and manage their bot deployments.',
          path: '/platform/whatsapp-accounts',
          apiPath: '/api/v1/accounts',
          renderer: 'whatsAppAccountsRuntimes',
          rendererOptions: { mode: 'sessions' },
          order: 35,
          navGroup: NAV_GROUPS.platform,
          refreshIntervalMs: 5000,
          mutation: 'durable',
          permission: 'bot.runtime.manage'
        },
      ]
    },
    registerRoutes(server, deps) {
      server.get('/api/v1/accounts', async () => deps.accountRuntimes.launcherState());
      server.post('/api/v1/whatsapp-accounts', async (request) =>
        deps.accountRuntimes.createWhatsAppAccount(createWhatsAppAccountBodySchema.parse(request.body ?? {}))
      );
      server.delete('/api/v1/whatsapp-accounts/:whatsAppAccountId', async (request) => {
        const { whatsAppAccountId } = whatsAppAccountIdParamsSchema.parse(request.params);
        return deps.accountRuntimes.deleteWhatsAppAccount(whatsAppAccountId, request.body);
      });
      server.get('/api/v1/runtime-context', async () => deps.accountRuntimes.runtimeContext());
      server.post('/api/v1/runtime-context/lifecycle', async (request) => {
        const body = runtimeContextLifecycleBodySchema.parse(request.body ?? {});
        const runtimes = await deps.accountRuntimes.runtimeStatesForRuntimeBindings(body.runtimeBindingIds);
        await Promise.all(runtimes.map((runtime) => {
          if (body.action === 'start') {
            return deps.accountRuntimes.startBot(runtime.envFile);
          }
          if (body.action === 'stop') {
            return deps.accountRuntimes.stopBot(runtime.envFile);
          }
          return deps.accountRuntimes.restartBot(runtime.envFile);
        }));
        return deps.accountRuntimes.runtimeContext();
      });
      server.post('/api/v1/whatsapp-sessions/link', async (request) => deps.whatsappLinks.linkNewSession(request.body));
      server.get('/api/v1/whatsapp-sessions/:sessionId/link', async (request) => {
        const { sessionId } = sessionIdParamsSchema.parse(request.params);
        return deps.whatsappLinks.sessionState(decodeURIComponent(sessionId));
      });
      server.post('/api/v1/whatsapp-sessions/:sessionId/link', async (request) => {
        const { sessionId } = sessionIdParamsSchema.parse(request.params);
        return deps.whatsappLinks.startSessionLink(decodeURIComponent(sessionId), request.body);
      });
      server.post('/api/v1/whatsapp-sessions/:sessionId/pairing-code', async (request) => {
        const { sessionId } = sessionIdParamsSchema.parse(request.params);
        return deps.whatsappLinks.requestPairingCode(decodeURIComponent(sessionId), request.body);
      });
      server.delete('/api/v1/whatsapp-sessions/:sessionId/link', async (request) => {
        const { sessionId } = sessionIdParamsSchema.parse(request.params);
        return deps.whatsappLinks.stopLinkSession(decodeURIComponent(sessionId));
      });
      server.delete('/api/v1/whatsapp-sessions/:sessionId/providers/:providerId', async (request) => {
        const params = sessionIdParamsSchema.extend({ providerId: z.string().trim().min(1) }).parse(request.params);
        return deps.whatsappLinks.unlinkProvider(decodeURIComponent(params.sessionId), {
          ...transportUnpairBodySchema.parse(request.body ?? {}),
          providerId: params.providerId
        });
      });
      server.delete('/api/v1/whatsapp-sessions/:sessionId', async (request) => {
        const { sessionId } = sessionIdParamsSchema.parse(request.params);
        return deps.whatsappLinks.forgetSession(decodeURIComponent(sessionId), request.body);
      });
      server.post('/api/v1/whatsapp-sessions', async (request) => {
        await deps.accountRuntimes.createSession(request.body);
        return deps.accountRuntimes.launcherState();
      });
      server.post('/api/v1/runtimes', async (request) => {
        await deps.accountRuntimes.createRuntime(request.body);
        return deps.accountRuntimes.launcherState();
      });
      server.get('/api/v1/runtimes/:envFile', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        return deps.accountRuntimes.runtimeState(decodeURIComponent(envFile));
      });
      server.post('/api/v1/runtimes/:envFile/settings', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        await deps.accountRuntimes.saveSettings(decodeURIComponent(envFile), request.body);
        return deps.accountRuntimes.runtimeState(decodeURIComponent(envFile));
      });
      server.post('/api/v1/runtimes/:envFile/start', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        const body = runtimeActionBodySchema.parse(request.body ?? {});
        await deps.accountRuntimes.startBot(decodeURIComponent(envFile), body.settings);
        return deps.accountRuntimes.runtimeState(decodeURIComponent(envFile));
      });
      server.post('/api/v1/runtimes/:envFile/stop', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        await deps.accountRuntimes.stopBot(decodeURIComponent(envFile));
        return deps.accountRuntimes.runtimeState(decodeURIComponent(envFile));
      });
      server.post('/api/v1/runtimes/:envFile/restart', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        await deps.accountRuntimes.restartBot(decodeURIComponent(envFile));
        return deps.accountRuntimes.runtimeState(decodeURIComponent(envFile));
      });
      server.delete('/api/v1/runtimes/:envFile', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        return deps.accountRuntimes.deleteRuntime(decodeURIComponent(envFile), request.body);
      });
      server.get('/api/v1/runtimes/:envFile/logs', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        const state = await deps.accountRuntimes.runtimeState(decodeURIComponent(envFile));
        return { envFile: state.envFile, logs: state.logs, logPath: state.logPath };
      });
      server.patch('/api/v1/runtimes/:envFile/names', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        return deps.accountRuntimes.saveRuntimeNames(decodeURIComponent(envFile), runtimeNamesBodySchema.parse(request.body ?? {}));
      });
      server.get('/api/v1/runtime-bridge', async () => deps.accountRuntimes.runtimeBridgeStatus());
      server.get('/api/v1/runtimes/:envFile/runtime-bridge', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        return deps.accountRuntimes.runtimeBridgeStatus(decodeURIComponent(envFile));
      });
      server.get('/api/v1/whatsapp-sessions/connection', async () => deps.accountRuntimes.whatsappConnectionStatus());
      server.get('/api/v1/runtimes/:envFile/whatsapp-connection', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        return deps.accountRuntimes.whatsappConnectionStatus(decodeURIComponent(envFile));
      });
      server.post('/api/v1/runtimes/:envFile/transport/:providerId/pairing-code', async (request) => {
        const { envFile, providerId } = transportProviderParamsSchema.parse(request.params);
        const runtime = await deps.accountRuntimes.runtimeState(decodeURIComponent(envFile));
        return deps.operations.executeOperatorConsoleAction('whatsapp.transport.pairing.request', {
          ...transportPairingCodeBodySchema.parse(request.body ?? {}),
          providerId,
          runtimeBindingId: runtime.runtimeBindingId
        });
      });
      server.post('/api/v1/runtimes/:envFile/transport/:providerId/qr', async (request) => {
        const { envFile, providerId } = transportProviderParamsSchema.parse(request.params);
        const runtime = await deps.accountRuntimes.runtimeState(decodeURIComponent(envFile));
        return deps.operations.executeOperatorConsoleAction('whatsapp.transport.qr.start', {
          ...z.object({ whatsAppAccountId: z.string().trim().min(1).optional() }).parse(request.body ?? {}),
          providerId,
          runtimeBindingId: runtime.runtimeBindingId
        });
      });
      server.delete('/api/v1/runtimes/:envFile/transport/:providerId', async (request) => {
        const { envFile, providerId } = transportProviderParamsSchema.parse(request.params);
        const runtime = await deps.accountRuntimes.runtimeState(decodeURIComponent(envFile));
        return deps.operations.executeOperatorConsoleAction('whatsapp.transport.unpair', {
          ...transportUnpairBodySchema.parse(request.body ?? {}),
          providerId,
          runtimeBindingId: runtime.runtimeBindingId
        });
      });
    }
  };
}

function runtimePolicyModule(): OperatorConsoleModule {
  return dataModule({
    id: 'runtime-policy',
    title: 'Runtime Policy',
    description: 'DB-backed RuntimeSetting and BotSetting controls, pending restart state, and raw advanced DB setting view.',
    navOrder: 60,
    path: '/runtime/policy',
    apiPath: '/api/v1/settings',
    renderer: 'workbench',
    rendererOptions: {
      sections: [{ kind: 'resource', title: 'Runtime Policy' }]
    },
    navGroup: NAV_GROUPS.operatorConsole,
    register(server, deps) {
      server.get('/api/v1/settings', async () => deps.operations.botSettings());
    }
  });
}

function accessPermissionsModule(): OperatorConsoleModule {
  return dataModule({
    id: 'access-permissions',
    title: 'Access & Permissions',
    description: 'Bot-admin access, roles, assignments, overrides, identities, and permissions.',
    navOrder: 80,
    path: '/bot/access',
    apiPath: '/api/v1/permissions',
    renderer: 'permissions',
    navGroup: NAV_GROUPS.bot,
    permissions: ['operator_console.read', 'permission.inspect'],
    runtimeContext: 'single-required',
    actions: [
      ...operatorConsoleActionsForDomain('permissions'),
      ...operatorConsoleActionsForDomain('owners'),
      ...operatorConsoleActionsForDomain('subowners'),
      ...operatorConsoleActionsForDomain('accounts')
    ],
    register(server, deps) {
      server.get('/api/v1/permissions', async (request) => {
        const query = request.query as { filter?: string | undefined; runtimeBindingId?: string | undefined };
        return deps.operations.permissionsView({
          runtimeBindingId: runtimeBindingQuerySchema.parse(query).runtimeBindingId,
          ...(query.filter ? { filter: query.filter } : {})
        });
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
    path: '/bot/developer/audit-ops',
    apiPath: '/api/v1/audit',
    renderer: 'auditOps',
    navGroup: NAV_GROUPS.bot,
    navSection: NAV_SECTIONS.developerTools,
    permissions: ['operator_console.read', 'audit.inspect', 'ops.inspect'],
    runtimeContext: 'single-required',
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
        const query = request.query as { status?: string | undefined; limit?: string | undefined; runtimeBindingId?: string | undefined };
        return deps.operations.outbox({
          runtimeBindingId: runtimeBindingQuerySchema.parse(query).runtimeBindingId,
          status: parseOutboxStatus(query.status),
          limit: parseOptionalInt(query.limit)
        });
      });
    }
  });
}

function commandParityModule(): OperatorConsoleModule {
  return dataModule({
    id: 'command-parity',
    title: 'Command Parity',
    description: 'Parity dashboard for registered bot-admin commands and dedicated console/action coverage.',
    navOrder: 140,
    path: '/bot/developer/command-parity',
    apiPath: '/api/v1/commands',
    renderer: 'workbench',
    rendererOptions: {
      sections: [{
        kind: 'list',
        title: 'Command Parity',
        preferredColumns: ['command', 'plane', 'mutation', 'operatorConsoleStatus', 'operatorConsoleActionIds']
      }]
    },
    navGroup: NAV_GROUPS.bot,
    navSection: NAV_SECTIONS.developerTools,
    runtimeContext: 'single-required',
    actions: [
      ...operatorConsoleActionsForDomain('owners'),
      ...operatorConsoleActionsForDomain('subowners'),
      ...operatorConsoleActionsForDomain('accounts')
    ],
    register(server, deps) {
      server.get('/api/v1/commands', async (request) => deps.operations.commandInventory(request.query ?? {}));
    }
  });
}

function advancedCatalogModule(): OperatorConsoleModule {
  return {
    manifest: {
      id: 'advanced-catalog',
      title: 'Developer Tools',
      description: 'Advanced catalog and generated action surfaces for development and emergency operations.',
      navOrder: 150,
      permissions: ['operator_console.read'],
      pages: [
        {
          id: 'advanced-catalog',
          title: 'Advanced Catalog',
          navLabel: 'Control Catalog',
          description: 'Searchable control/action catalog and internal classifications.',
          path: '/bot/developer/catalog',
          apiPath: '/api/v1/operator-console/catalog',
          renderer: 'workbench',
          rendererOptions: {
            sections: [
              {
                kind: 'list',
                title: 'Controls',
                valuePath: 'controls',
                preferredColumns: ['id', 'label', 'domain', 'section', 'plane', 'visibility', 'configurable', 'dangerous']
              },
              {
                kind: 'list',
                title: 'Actions',
                valuePath: 'actions',
                preferredColumns: ['id', 'label', 'domain', 'section', 'plane', 'visibility', 'dangerous']
              },
              { kind: 'resource', title: 'Catalog Metadata', valuePath: 'planes' }
            ]
          },
          order: 150,
          navGroup: NAV_GROUPS.bot,
          navSection: NAV_SECTIONS.developerTools,
          mutation: 'none'
        },
        {
          id: 'developer-actions',
          title: 'Action Runner',
          navLabel: 'Action Runner',
          description: 'Developer-only generated action forms for low-level operator-console APIs.',
          path: '/bot/developer/actions',
          apiPath: '/api/v1/operator-console/catalog',
          renderer: 'developerActions',
          order: 151,
          navGroup: NAV_GROUPS.bot,
          navSection: NAV_SECTIONS.developerTools,
          mutation: 'durable',
          dangerous: true
        }
      ]
    },
    registerRoutes() {}
  };
}

function databaseModule(): OperatorConsoleModule {
  return dataModule({
    id: 'database',
    title: 'Database',
    description: 'Database connectivity and migration readiness.',
    navOrder: 15,
    path: '/runtime/database',
    apiPath: '/api/v1/database',
    renderer: 'workbench',
    rendererOptions: {
      sections: [{ kind: 'resource', title: 'Database' }]
    },
    navGroup: NAV_GROUPS.operatorConsole,
    refreshIntervalMs: 30000,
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
        path: '/home',
        apiPath: '/api/v1/overview',
        renderer: 'overview',
        order: 10,
        refreshIntervalMs: 15000,
        mutation: 'none'
      }]
    },
    registerRoutes(server, deps) {
      server.get('/api/v1/overview', async () => {
        const [overview, state] = await Promise.all([
          deps.operations.overview(),
          deps.accountRuntimes.launcherState()
        ]);
        const runningWhatsAppAccountIds = new Set(
          state.runtimes
            .filter((runtime) => runtime.bot.running)
            .map((runtime) => runtime.whatsAppAccountId)
        );
        const accountIds = new Set(
          state.sessions.map((session) => session.whatsAppAccountId ?? session.whatsAppSessionId)
        );
        const linkedAccountIds = new Set(
          state.sessions
            .filter((session) => session.whatsAppAccountWid || session.whatsAppSessionWid)
            .map((session) => session.whatsAppAccountId ?? session.whatsAppSessionId)
        );
        return {
          ...overview,
          bots: {
            total: accountIds.size,
            running: runningWhatsAppAccountIds.size,
            linked: linkedAccountIds.size,
            whatsappRuntimeEnabled: new Set(
              state.runtimes
                .filter((runtime) => runtime.settings.enableWhatsappRuntime)
                .map((runtime) => runtime.whatsAppSessionId)
            ).size
          },
          runtimes: {
            total: state.runtimes.length,
            running: state.runtimes.filter((runtime) => runtime.bot.running).length,
            whatsappRuntimeEnabled: state.runtimes.filter((runtime) => runtime.settings.enableWhatsappRuntime).length
          },
          metrics: operatorOverviewMetrics({
            bots: {
              total: accountIds.size,
              running: runningWhatsAppAccountIds.size,
              linked: linkedAccountIds.size,
              whatsappRuntimeEnabled: new Set(
                state.runtimes
                  .filter((runtime) => runtime.settings.enableWhatsappRuntime)
                  .map((runtime) => runtime.whatsAppSessionId)
              ).size
            },
            runtimes: {
              total: state.runtimes.length,
              running: state.runtimes.filter((runtime) => runtime.bot.running).length,
              whatsappRuntimeEnabled: state.runtimes.filter((runtime) => runtime.settings.enableWhatsappRuntime).length
            },
            groups: overview.groups,
            plugins: overview.plugins,
            recentAuditCount: overview.recentAuditCount
          })
        };
      });
    }
  };
}

function groupsModule(): OperatorConsoleModule {
  return dataModule({
    id: 'groups',
    title: 'Groups & Communities',
    description: 'WhatsApp group and community inventory, parent-child relationships, live settings, and member operations.',
    navOrder: 30,
    path: '/bot/people/groups',
    apiPath: '/api/v1/groups/tree',
    renderer: 'groups',
    navGroup: NAV_GROUPS.bot,
    navSection: NAV_SECTIONS.people,
    refreshIntervalMs: 15000,
    runtimeContext: 'single-required',
    actions: operatorConsoleActionsForDomain('groups'),
    register(server, deps) {
      server.get('/api/v1/groups/tree', async (request) => deps.operations.groupCommunityTree(request.query ?? {}));
      server.post('/api/v1/groups/discover', async (request) => deps.operations.discoverGroupsForBinding(request.body ?? {}));
      server.post('/api/v1/groups', async (request) => deps.operations.createWhatsappGroup(request.body ?? {}));
      server.post('/api/v1/communities', async (request) => deps.operations.createWhatsappCommunity(request.body ?? {}));
      server.get('/api/v1/groups/:chatId/live', async (request) =>
        deps.operations.groupLiveDetail({
          ...(request.params as { chatId: string }),
          ...(request.query as { runtimeBindingId?: string | undefined })
        })
      );
      server.patch('/api/v1/groups/:chatId/enrollment', async (request) =>
        deps.operations.updateGroupEnrollment({
          ...(request.params as { chatId: string }),
          ...(request.body as Record<string, unknown> | undefined)
        })
      );
      server.patch('/api/v1/groups/:chatId/management-mode', async (request) =>
        deps.operations.updateGroupManagementMode({
          ...(request.params as { chatId: string }),
          ...(request.body as Record<string, unknown> | undefined)
        })
      );
      server.post('/api/v1/groups/:chatId/scopes/:scopeId', async (request) =>
        deps.operations.attachGroupScope({
          ...(request.params as { chatId: string; scopeId: string }),
          ...(request.body as Record<string, unknown> | undefined)
        })
      );
      server.delete('/api/v1/groups/:chatId/scopes/:scopeId', async (request) =>
        deps.operations.detachGroupScope({
          ...(request.params as { chatId: string; scopeId: string }),
          ...(request.query as { runtimeBindingId?: string | undefined })
        })
      );
      server.patch('/api/v1/groups/:chatId/settings', async (request) =>
        deps.operations.updateWhatsappGroupSettings({
          ...(request.params as { chatId: string }),
          ...(request.body as Record<string, unknown> | undefined)
        })
      );
      server.post('/api/v1/groups/:chatId/revoke-invite', async (request) =>
        deps.operations.revokeWhatsappGroupInvite({
          ...(request.params as { chatId: string }),
          ...(request.body as Record<string, unknown> | undefined)
        })
      );
      server.post('/api/v1/groups/:chatId/participants', async (request) =>
        deps.operations.addWhatsappGroupParticipants({
          ...(request.params as { chatId: string }),
          ...(request.body as Record<string, unknown> | undefined)
        })
      );
      server.delete('/api/v1/groups/:chatId/participants/:participantWid', async (request) =>
        deps.operations.removeWhatsappGroupParticipant({
          ...(request.params as { chatId: string; participantWid: string }),
          ...(request.query as { runtimeBindingId?: string | undefined })
        })
      );
      server.post('/api/v1/groups/:chatId/participants/:participantWid/promote', async (request) =>
        deps.operations.setWhatsappGroupParticipantAdmin({
          ...(request.params as { chatId: string; participantWid: string }),
          ...(request.body as Record<string, unknown> | undefined),
          admin: true
        })
      );
      server.post('/api/v1/groups/:chatId/participants/:participantWid/demote', async (request) =>
        deps.operations.setWhatsappGroupParticipantAdmin({
          ...(request.params as { chatId: string; participantWid: string }),
          ...(request.body as Record<string, unknown> | undefined),
          admin: false
        })
      );
      server.post('/api/v1/groups/:chatId/leave', async (request) =>
        deps.operations.leaveWhatsappGroup({
          ...(request.params as { chatId: string }),
          ...(request.body as Record<string, unknown> | undefined)
        })
      );
      server.post('/api/v1/groups/:chatId/dismantle', async (request) =>
        deps.operations.dismantleWhatsappGroup({
          ...(request.params as { chatId: string }),
          ...(request.body as Record<string, unknown> | undefined)
        })
      );
      server.post('/api/v1/communities/:chatId/groups', async (request) =>
        deps.operations.createWhatsappCommunityChildGroup({
          ...(request.params as { chatId: string }),
          body: request.body ?? {}
        })
      );
      server.delete('/api/v1/communities/:communityChatId/groups/:childChatId', async (request) =>
        deps.operations.unlinkWhatsappCommunityChild({
          ...(request.params as { communityChatId: string; childChatId: string }),
          ...(request.query as { runtimeBindingId?: string | undefined })
        })
      );
      server.post('/api/v1/communities/:chatId/dismantle', async (request) =>
        deps.operations.dismantleWhatsappCommunity({
          ...(request.params as { chatId: string }),
          ...(request.body as Record<string, unknown> | undefined)
        })
      );
      server.get('/api/v1/whatsapp/native-controls', async (request) =>
        deps.operations.nativeControlCatalog(request.query ?? {})
      );
      server.post('/api/v1/whatsapp/native-controls/mutate', async (request) =>
        deps.operations.mutateNativeControl(request.body ?? {})
      );
      server.post('/api/v1/whatsapp/native-controls/bulk', async (request) =>
        deps.operations.bulkMutateNativeControl(request.body ?? {})
      );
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
      actions: [
        ...operatorConsoleActionsForDomain('scopes'),
        ...operatorConsoleActionsForDomain('official-plugin-settings')
      ],
      pages: [{
        id: 'scopes',
        title: 'Scopes',
        navLabel: 'Scopes',
        description: 'Scope hierarchy used by plugins, permissions, and language settings.',
        path: '/bot/scopes',
        apiPath: '/api/v1/scopes',
        renderer: 'scopes',
        order: 40,
        navGroup: NAV_GROUPS.bot,
        refreshIntervalMs: 15000,
        runtimeContext: 'single-required',
        mutation: 'none'
      }]
    },
    registerRoutes(server, deps) {
      server.get('/api/v1/scopes', async (request) => deps.operations.scopesDump(request.query ?? {}));
      server.get('/api/v1/scopes/tree', async (request) => {
        const query = request.query as { rootScopeId?: string | undefined; runtimeBindingId?: string | undefined };
        return deps.operations.scopeTree({
          runtimeBindingId: runtimeBindingQuerySchema.parse(query).runtimeBindingId,
          ...(query.rootScopeId ? { rootScopeId: query.rootScopeId } : {})
        });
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
      actions: [
        ...operatorConsoleActionsForDomain('plugins'),
        ...operatorConsoleActionsForDomain('official-plugin-settings')
      ],
      pages: [
        {
          id: 'plugin-catalog',
          title: 'WABS',
          navLabel: 'WABS',
          description: 'WhatsApp Bot Store. Discover, inspect, install, update, and manage plugin registry sources.',
          path: '/plugins/wabs',
          apiPath: '/api/v1/plugin-store',
          renderer: 'pluginCatalog',
          order: 90,
          navGroup: NAV_GROUPS.plugins,
          mutation: 'durable',
          permission: 'plugin.inspect'
        },
        {
          id: 'plugin-sideload',
          title: 'Plugin Sideload',
          navLabel: 'Plugin Sideload',
          description: 'Install a plugin package from an explicit source for development or controlled operations.',
          path: '/plugins/sideload',
          apiPath: '/api/v1/plugin-store',
          renderer: 'pluginSideload',
          order: 95,
          navGroup: NAV_GROUPS.plugins,
          mutation: 'durable',
          dangerous: true,
          permission: 'plugin.install'
        }
      ]
    },
    registerRoutes(server, deps) {
      server.get('/api/v1/plugin-store', async (request) => deps.operations.pluginStoreOverview(optionalRuntimeBindingQuerySchema.parse(request.query ?? {})));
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
        return deps.operations.pluginStoreDetail(pluginId, optionalRuntimeBindingQuerySchema.parse(request.query ?? {}));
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
      server.get('/api/v1/plugins/official.send-group-history/:scopeId/preparation', async (request) =>
        deps.operations.sendGroupHistoryPreparationState(sendGroupHistoryScopeContextSchema.parse({
          ...(request.params as Record<string, unknown>),
          ...(request.query as Record<string, unknown>)
        }))
      );
      server.post('/api/v1/plugins/official.nl-assistant/model-provider/test', async (request) => {
        const body = assistantProviderTestSchema.parse(request.body ?? {});
        return testAssistantModelProvider({
          provider: body.provider,
          endpoint: body.endpoint
        });
      });
    }
  };
}

function operatorOverviewMetrics(input: {
  bots: { total: number; running: number; linked: number; whatsappRuntimeEnabled: number };
  runtimes: { total: number; running: number; whatsappRuntimeEnabled: number };
  groups: { total: number };
  plugins: { installed: number; installationRows?: number | undefined; enabledInstances: number };
  recentAuditCount: number;
}) {
  return [
    {
      id: 'bots-running',
      label: 'Bots Running',
      value: input.bots.running,
      detail: `${input.bots.total} WhatsApp accounts, ${input.runtimes.total} runtimes`
    },
    {
      id: 'groups',
      label: 'Groups',
      value: input.groups.total
    },
    {
      id: 'installed-plugins',
      label: 'Installed Plugins',
      value: input.plugins.installed,
      detail: `${input.plugins.enabledInstances} enabled scope instances, ${input.plugins.installationRows ?? input.plugins.installed} install rows`
    },
    {
      id: 'recent-audit',
      label: 'Recent Audit',
      value: input.recentAuditCount
    }
  ];
}

function catalogPageModule(input: {
  id: string;
  title: string;
  description: string;
  navOrder: number;
  path?: string | undefined;
  renderer: OperatorConsoleModule['manifest']['pages'][number]['renderer'];
  rendererOptions?: OperatorConsoleModule['manifest']['pages'][number]['rendererOptions'] | undefined;
  navGroup?: OperatorConsoleNavGroup | undefined;
  navSection?: OperatorConsoleNavSection | undefined;
}): OperatorConsoleModule {
  return dataModule({
    id: input.id,
    title: input.title,
    description: input.description,
    navOrder: input.navOrder,
    path: input.path,
    apiPath: '/api/v1/operator-console/catalog',
    renderer: input.renderer,
    rendererOptions: input.rendererOptions,
    navGroup: input.navGroup,
    navSection: input.navSection,
    permissions: ['operator_console.read'],
    register() {}
  });
}

function dataModule(input: {
  id: string;
  title: string;
  description: string;
  navOrder: number;
  path?: string | undefined;
  apiPath: string;
  renderer: OperatorConsoleModule['manifest']['pages'][number]['renderer'];
  rendererOptions?: OperatorConsoleModule['manifest']['pages'][number]['rendererOptions'] | undefined;
  navGroup?: OperatorConsoleNavGroup | undefined;
  navSection?: OperatorConsoleNavSection | undefined;
  navParentId?: string | undefined;
  permissions?: string[] | undefined;
  register: OperatorConsoleModule['registerRoutes'];
  actions?: OperatorConsoleModule['manifest']['actions'] | undefined;
  refreshIntervalMs?: number | undefined;
  runtimeContext?: OperatorConsoleModule['manifest']['pages'][number]['runtimeContext'] | undefined;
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
        path: input.path ?? fallbackPagePath(input.id),
        apiPath: input.apiPath,
        renderer: input.renderer,
        ...(input.rendererOptions ? { rendererOptions: input.rendererOptions } : {}),
        order: input.navOrder,
        ...(input.navGroup ? { navGroup: input.navGroup } : {}),
        ...(input.navSection ? { navSection: input.navSection } : {}),
        ...(input.navParentId ? { navParentId: input.navParentId } : {}),
        ...(input.refreshIntervalMs ? { refreshIntervalMs: input.refreshIntervalMs } : {}),
        ...(input.runtimeContext ? { runtimeContext: input.runtimeContext } : {}),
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
