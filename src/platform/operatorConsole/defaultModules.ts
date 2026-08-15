import { z } from 'zod';
import type { OperatorConsoleModule } from './moduleRegistry';
import type { OperatorConsoleNavGroup, OperatorConsoleNavSection } from './types';
import { operatorConsoleActionsForDomain } from './actionDefinitions';
import { operatorConsoleOverview } from './overviewService';
import { OperatorConsoleNotificationCenterService } from './notificationCenterService';
import { ASSISTANT_MODEL_PROVIDERS, testAssistantModelProvider } from '../nlAssistant';
import { chatArchiveHtmlContentSecurityPolicy } from '../chatArchive/chatArchiveHtmlEnhancement';
import type { GroupControlGovernorStatus } from '../transport/groupControlGovernor';

const envFileParamsSchema = z.object({
  envFile: z.string().min(1)
});

const transportProviderParamsSchema = envFileParamsSchema.extend({
  providerId: z.string().trim().min(1)
});

const sessionIdParamsSchema = z.object({
  sessionId: z.string().min(1)
});

const notificationIdParamsSchema = z.object({
  id: z.string().trim().min(1)
});

const whatsAppAccountIdParamsSchema = z.object({
  whatsAppAccountId: z.string().trim().min(1)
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

const pluginRemovalAbandonBodySchema = z.object({
  pluginId: z.string().trim().min(1),
  consumerKey: z.string().trim().min(1),
  processInstanceId: z.string().trim().min(1),
  confirmation: z.literal('CONFIRM')
}).strict();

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
const eventTerminateScopeParamsSchema = eventProfileOptionsScopeParamsSchema.extend({
  eventId: z.string().trim().min(1)
});
const eventTerminateScopeContextSchema = eventTerminateScopeParamsSchema.merge(runtimeBindingQuerySchema);
const eventAdoptionScopeContextSchema = eventProfileOptionsScopeParamsSchema.merge(runtimeBindingQuerySchema).extend({
  profileId: z.preprocess(firstQueryValue, z.string().trim().min(1))
});
const sendGroupHistoryScopeParamsSchema = z.object({
  scopeId: z.string().trim().min(1)
});
const sendGroupHistoryScopeContextSchema = sendGroupHistoryScopeParamsSchema.merge(runtimeBindingQuerySchema);
const sendGroupHistoryPreflightBodySchema = runtimeBindingQuerySchema.extend({
  chatId: z.string().trim().regex(/^[^\s@]+@g\.us$/i),
  formats: z.array(z.enum(['pdf', 'html', 'txt', 'json'])).min(1),
  historyDays: z.number().int().positive().max(3650).nullable()
}).strict();

const assistantProviderTestSchema = z.object({
  provider: z.enum(ASSISTANT_MODEL_PROVIDERS),
  endpoint: z.string().url().optional()
});

const NAV_GROUPS = {
  operatorConsole: { id: 'operator-console', label: 'Operator Console', order: 10, icon: 'runtime' },
  platform: { id: 'platform', label: 'Platform', order: 20, icon: 'whatsapp' }
} satisfies Record<string, OperatorConsoleNavGroup>;

const NAV_SECTIONS = {
  accountBot: { id: 'account-bot', label: 'Bot', order: 40, icon: 'bot' },
  platformPlugins: { id: 'platform-plugins', label: 'Plugins', order: 90, icon: 'plugins' }
} satisfies Record<string, OperatorConsoleNavSection>;

const WHATSAPP_ACCOUNTS_PROVIDERS_PAGE_ID = 'whatsapp-accounts-providers';

function fallbackPagePath(id: string): string {
  return `/pages/${encodeURIComponent(id)}`;
}

export function createDefaultOperatorConsoleModules(): OperatorConsoleModule[] {
  return [
    overviewModule(),
    platformSettingsModule(),
    containerRuntimeModule(),
    whatsAppAccountsProvidersModule(),
    whatsAppWebModule(),
    groupsModule(),
    scopesModule(),
    accessPermissionsModule(),
    pluginsModule()
  ];
}

function overviewModule(): OperatorConsoleModule {
  return {
    manifest: {
      id: 'operator-overview',
      title: 'Overview',
      description: 'Operational health, attention items, and next actions for the WhatsApp bot platform.',
      navOrder: 1,
      permissions: ['operator_console.read'],
      actions: [],
      pages: [
        {
          id: 'operator-overview',
          title: 'Overview',
          navLabel: 'Overview',
          description: 'Operational health, attention items, and next actions for the WhatsApp bot platform.',
          path: '/operator-console/overview',
          apiPath: '/api/v1/operator-console/overview',
          renderer: 'overview',
          order: 1,
          refreshIntervalMs: 2000,
          mutation: 'none',
          permission: 'operator_console.read'
        },
        {
          id: 'operator-notifications',
          title: 'Notifications',
          navLabel: 'Notifications',
          description: 'Review active, unread, dismissed, and resolved operator notifications.',
          path: '/operator-console/notifications',
          apiPath: '/api/v1/operator-console/notifications',
          renderer: 'notifications',
          order: 2,
          refreshIntervalMs: 10000,
          mutation: 'none',
          permission: 'operator_console.read'
        }
      ]
    },
    registerRoutes(server, deps) {
      const notifications = deps.notifications ?? new OperatorConsoleNotificationCenterService({
        accountRuntimes: deps.accountRuntimes,
        operations: deps.operations
      });
      server.get('/api/v1/operator-console/overview', async () => operatorConsoleOverview({
        accountRuntimes: deps.accountRuntimes,
        operations: deps.operations
      }));
      server.get('/api/v1/operator-console/notifications/summary', async () => notifications.summary());
      server.get('/api/v1/operator-console/notifications', async (request) => notifications.list(request.query ?? {}));
      server.patch('/api/v1/operator-console/notifications/:id', async (request) => {
        const { id } = notificationIdParamsSchema.parse(request.params);
        return notifications.updateNotification(id, request.body ?? {});
      });
      server.post('/api/v1/operator-console/notifications/read-all', async (request) => notifications.markAllRead(request.body ?? {}));
    }
  };
}

function platformSettingsModule(): OperatorConsoleModule {
  const pages = [
    {
      id: 'console-auth-token',
      title: 'Settings',
      description: 'Operator console authentication and recovery settings.',
      path: '/operator-console/settings',
      order: 10,
      renderer: 'controls' as const,
      navGroup: NAV_GROUPS.operatorConsole,
      controlFilter: {
        ids: [
          'bootstrap.OPERATOR_CONSOLE_ADMIN_TOKEN',
          'bootstrap.OPERATOR_CONSOLE_SESSION_SECRET',
          'botSetting.operatorConsole.startOnBoot'
        ]
      }
    },
    {
      id: 'platform-remote-access',
      title: 'Tailscale / remote access',
      description: 'Remote operator-console access and private Tailscale exposure.',
      path: '/runtime/remote-access',
      order: 20,
      renderer: 'remoteAccess' as const,
      navGroup: NAV_GROUPS.operatorConsole
    },
    {
      id: 'secret-resolution',
      title: 'Secret Resolution',
      description: 'Secret provider and encryption bootstrap settings.',
      path: '/runtime/secrets',
      order: 30,
      renderer: 'controls' as const,
      navGroup: NAV_GROUPS.operatorConsole,
      controlFilter: {
        ids: [
          'bootstrap.SECRET_PROVIDER',
          'bootstrap.SECRET_ENCRYPTION_KEY',
          'bootstrap.VAULT_ADDR',
          'bootstrap.VAULT_TOKEN',
          'bootstrap.VAULT_TRANSIT_KEY'
        ]
      }
    },
    {
      id: 'platform-language',
      title: 'Language',
      description: 'Platform language pack installation, generation, and default locale.',
      path: '/runtime/language',
      order: 45,
      renderer: 'language' as const,
      navGroup: NAV_GROUPS.platform,
      navParentId: WHATSAPP_ACCOUNTS_PROVIDERS_PAGE_ID,
      navSection: NAV_SECTIONS.accountBot,
      runtimeContext: 'single-required' as const
    },
    {
      id: 'chat-archive',
      title: 'Chat Archive',
      description: 'Browse archived chats, export transcripts, and configure archive capture and access policy.',
      path: '/whatsapp/archive',
      order: 44,
      renderer: 'chatArchive' as const,
      refreshIntervalMs: 15000,
      navGroup: NAV_GROUPS.platform,
      navParentId: WHATSAPP_ACCOUNTS_PROVIDERS_PAGE_ID,
      navSection: NAV_SECTIONS.accountBot,
      runtimeContext: 'single-required' as const
    }
  ];
  return {
    manifest: {
      id: 'platform-settings',
      title: 'Platform Settings',
      description: 'Private remote access, language, and chat archive settings.',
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
        ...(page.id === 'chat-archive'
          ? {
              rendererOptions: {
                transcriptApiPath: '/api/v1/chat/archive/messages',
                transcriptDetailApiPath: '/api/v1/chat/archive/messages/:searchDocumentId',
                exportApiPath: '/api/v1/chat/archive-export'
              }
            }
          : {}),
        ...(page.controlFilter ? { controlFilter: page.controlFilter } : {}),
        order: page.order,
        navGroup: page.navGroup,
        ...(page.navParentId ? { navParentId: page.navParentId } : {}),
        ...(page.navSection ? { navSection: page.navSection } : {}),
        ...(page.refreshIntervalMs ? { refreshIntervalMs: page.refreshIntervalMs } : {}),
        ...(page.runtimeContext ? { runtimeContext: page.runtimeContext } : {}),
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
      server.get('/api/v1/chat/archive/messages', async (request) => deps.operations.chatArchiveMessages(request.query));
      server.get('/api/v1/chat/archive/messages/:searchDocumentId', async (request) => deps.operations.chatArchiveMessageDetail({
        ...(request.params as Record<string, unknown>),
        ...(request.query as Record<string, unknown>)
      }));
      server.delete('/api/v1/chat/archive', async (request) => deps.operations.deleteChatArchive(request.query as Record<string, unknown>));
      server.get('/api/v1/chat/archive-export', async (request, reply) => {
        const document = await deps.operations.chatArchiveExport(request.query as Record<string, string | undefined>);
        reply.header('Content-Disposition', `${document.disposition}; filename="${document.filename}"`);
        reply.type(document.mimeType);
        if (document.coverage) {
          reply.header('X-Archive-Completeness', document.coverage.completeness);
          reply.header('X-Archive-Total-Messages', String(document.coverage.totalMessageCount));
          reply.header('X-Archive-Included-Messages', String(document.coverage.includedMessageCount));
          reply.header('X-Archive-Omitted-Messages', String(document.coverage.omittedMessageCount));
        }
        reply.header('X-Content-Type-Options', 'nosniff');
        reply.header('Cross-Origin-Resource-Policy', 'same-origin');
        reply.header('Referrer-Policy', 'no-referrer');
        if (document.disposition === 'inline' && document.mimeType.startsWith('text/html')) {
          reply.header('Content-Security-Policy', chatArchiveHtmlContentSecurityPolicy({
            frameAncestors: true
          }));
          reply.header('X-Frame-Options', 'DENY');
        }
        return reply.send(document.buffer);
      });
      server.get('/api/v1/chat/archive/media/:mediaId/download', async (request, reply) => {
        const document = await deps.operations.chatArchiveMediaDownload({
          ...(request.params as Record<string, unknown>),
          ...(request.query as Record<string, unknown>)
        });
        reply.header('Content-Disposition', `${document.disposition}; filename="${document.filename}"`);
        reply.type(document.mimeType);
        reply.header('X-Content-Type-Options', 'nosniff');
        reply.header('Cross-Origin-Resource-Policy', 'same-origin');
        reply.header('Referrer-Policy', 'no-referrer');
        return reply.send(document.buffer);
      });
      server.get('/api/v1/chat/archive-policy', async (request) => deps.operations.chatArchivePolicy(request.query ?? {}));
      server.post('/api/v1/chat/archive-policy', async (request) => deps.operations.setChatArchivePolicy(request.body ?? {}));
      server.get('/api/v1/plugins/official.community-events/profiles/:scopeId/options', async (request) =>
        deps.operations.officialEventsProfileOptions(eventProfileOptionsScopeContextSchema.parse({
          ...(request.params as Record<string, unknown>),
          ...(request.query as Record<string, unknown>)
        })));
      server.post('/api/v1/plugins/official.community-events/profiles/:scopeId/questions/rename', async (request) =>
        deps.operations.renameOfficialEventProfileQuestion({
          ...eventProfileOptionsScopeContextSchema.parse({
            ...(request.params as Record<string, unknown>),
            ...(request.query as Record<string, unknown>)
          }),
          ...(request.body && typeof request.body === 'object' && !Array.isArray(request.body)
            ? request.body as Record<string, unknown>
            : {})
        }));
      server.get('/api/v1/plugins/official.community-events/events/:scopeId', async (request) =>
        deps.operations.officialEventsForScope(eventProfileOptionsScopeContextSchema.parse({
          ...(request.params as Record<string, unknown>),
          ...(request.query as Record<string, unknown>)
        })));
      server.post('/api/v1/plugins/official.community-events/events/:scopeId/:eventId/terminate', async (request) =>
        deps.operations.terminateOfficialEvent({
          ...eventTerminateScopeContextSchema.parse({
            ...(request.params as Record<string, unknown>),
            ...(request.query as Record<string, unknown>)
          }),
          ...(request.body && typeof request.body === 'object' && !Array.isArray(request.body) ? request.body as Record<string, unknown> : {})
        }));
      server.post('/api/v1/plugins/official.community-events/events/:scopeId/:eventId/calendar-hint/replay', async (request) =>
        deps.operations.replayOfficialEventCalendarHint(eventTerminateScopeContextSchema.parse({
          ...(request.params as Record<string, unknown>),
          ...(request.query as Record<string, unknown>)
        })));
      server.post('/api/v1/plugins/official.community-events/events/:scopeId/:eventId/calendar', async (request) =>
        deps.operations.setOfficialEventCalendarDisposition({
          ...eventTerminateScopeContextSchema.parse({
            ...(request.params as Record<string, unknown>),
            ...(request.query as Record<string, unknown>)
          }),
          ...(request.body && typeof request.body === 'object' && !Array.isArray(request.body) ? request.body as Record<string, unknown> : {})
        }));
      server.post('/api/v1/plugins/official.community-events/events/:scopeId/:eventId/calendar-ownership', async (request) =>
        deps.operations.assignOfficialEventCalendarOwnership({
          ...eventTerminateScopeContextSchema.parse({
            ...(request.params as Record<string, unknown>),
            ...(request.query as Record<string, unknown>)
          }),
          ...(request.body && typeof request.body === 'object' && !Array.isArray(request.body) ? request.body as Record<string, unknown> : {})
        }));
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
        reply.header('Content-Disposition', `inline; filename="${document.filename}"`);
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
      title: 'Bot containers',
      description: 'WhatsApp account bot container status and lifecycle controls.',
      navOrder: 31,
      permissions: ['operator_console.read', 'bot.runtime.manage'],
      actions: [],
      pages: [{
        id: 'container-runtime',
        title: 'Bot containers',
        navLabel: 'Bot containers',
        description: 'WhatsApp account bot container status and lifecycle controls.',
        path: '/runtime/services',
        apiPath: '/api/v1/container-runtime',
        renderer: 'containerRuntime',
        order: 31,
        navGroup: NAV_GROUPS.platform,
        navParentId: WHATSAPP_ACCOUNTS_PROVIDERS_PAGE_ID,
        refreshIntervalMs: 2000,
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
        order: 40,
        navGroup: NAV_GROUPS.platform,
        navParentId: WHATSAPP_ACCOUNTS_PROVIDERS_PAGE_ID,
        navSection: NAV_SECTIONS.accountBot,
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

function whatsAppAccountsProvidersModule(): OperatorConsoleModule {
  const actions = [
    ...operatorConsoleActionsForDomain('container-runtime').filter((action) =>
      action.id === 'compose.bot.start' ||
      action.id === 'compose.bot.stop' ||
      action.id === 'compose.bot.restart'
    ),
  ];
  return {
    manifest: {
      id: 'whatsapp-accounts-providers',
      title: 'WhatsApp Accounts & Providers',
      description: 'Link primary WhatsApp providers, inspect account links, and manage secondary provider policy.',
      navOrder: 30,
      permissions: ['operator_console.read', 'bot.runtime.manage'],
      actions,
      pages: [
        {
          id: 'whatsapp-accounts-providers',
          title: 'WhatsApp Accounts & Providers',
          navLabel: 'WhatsApp Accounts & Providers',
          description: 'Link primary WhatsApp providers, inspect account links, and manage secondary provider policy.',
          path: '/platform/whatsapp-accounts-providers',
          apiPath: '/api/v1/accounts',
          renderer: 'whatsAppAccountsProviders',
          rendererOptions: { mode: 'sessions' },
          order: 30,
          navGroup: NAV_GROUPS.platform,
          refreshIntervalMs: 5000,
          mutation: 'durable',
          permission: 'bot.runtime.manage'
        },
        {
          id: 'group-control-traffic',
          title: 'Group Control Traffic',
          navLabel: 'Traffic policy',
          description: 'Tune account-wide pacing and adaptive cooldowns for WhatsApp group and community controls.',
          path: '/platform/whatsapp-accounts-providers/group-control-traffic',
          apiPath: '/api/v1/operator-console/controls',
          renderer: 'controls',
          controlFilter: { domains: ['whatsapp-accounts-providers'] },
          order: 31,
          navGroup: NAV_GROUPS.platform,
          navParentId: WHATSAPP_ACCOUNTS_PROVIDERS_PAGE_ID,
          navSection: NAV_SECTIONS.accountBot,
          runtimeContext: 'single-required',
          mutation: 'durable',
          permission: 'bot.runtime.manage'
        },
        {
          id: 'group-control-governor-status',
          title: 'Group Control Status',
          navLabel: 'Traffic status',
          description: 'Inspect the selected account runtime queue, provider cooldown, persistence health, and counters.',
          path: '/platform/whatsapp-accounts-providers/group-control-status',
          apiPath: '/api/v1/group-control-governor/status',
          renderer: 'workbench',
          rendererOptions: {
            sections: [
              { kind: 'resource', title: 'Account runtime', valuePath: 'account' },
              { kind: 'resource', title: 'Group-control governor', valuePath: 'governor' }
            ]
          },
          order: 32,
          navGroup: NAV_GROUPS.platform,
          navParentId: WHATSAPP_ACCOUNTS_PROVIDERS_PAGE_ID,
          navSection: NAV_SECTIONS.accountBot,
          runtimeContext: 'single-required',
          refreshIntervalMs: 5000,
          mutation: 'none',
          permission: 'operator_console.read'
        }
      ]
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
      server.get('/api/v1/accounts', async () => deps.accountRuntimes.launcherState());
      server.get('/api/v1/group-control-governor/status', async (request) => {
        const { runtimeBindingId } = runtimeBindingQuerySchema.parse(request.query ?? {});
        const [runtime] = await deps.accountRuntimes.runtimeStatesForRuntimeBindings([runtimeBindingId]);
        if (!runtime) {
          throw Object.assign(new Error(`Unknown bot runtime binding ${runtimeBindingId}.`), { statusCode: 404 });
        }
        const connection = await deps.accountRuntimes.whatsappConnectionStatus(runtime.envFile);
        return {
          account: {
            label: runtime.runtimeBindingDisplayName
              ?? runtime.whatsAppAccountDisplayName
              ?? runtime.whatsAppAccountFormattedPhoneNumber
              ?? runtime.whatsAppAccountWid
              ?? runtime.runtimeBindingId,
            runtimeBindingId: runtime.runtimeBindingId,
            whatsAppAccountId: runtime.whatsAppAccountId,
            envFile: runtime.envFile,
            connectionState: connection.runtimeStatus?.state ?? 'unavailable'
          },
          governor: groupControlGovernorWorkbenchStatus(
            connection.runtimeStatus?.transport.groupControlGovernor,
            connection.runtimeStatusError
          )
        };
      });
      server.delete('/api/v1/whatsapp-accounts/:whatsAppAccountId', async (request) => {
        const { whatsAppAccountId } = whatsAppAccountIdParamsSchema.parse(request.params);
        const providerLogout = await deps.whatsappLinks.unlinkAccountProvidersForDeletion(whatsAppAccountId, request.body);
        if (providerLogout.failed.length) {
          const failedProviders = providerLogout.failed.map((failure) => `${failure.providerId} (${failure.error})`).join(', ');
          throw Object.assign(new Error(`WhatsApp provider logout failed before account deletion: ${failedProviders}`), {
            statusCode: 409,
            providerLogout
          });
        }
        const body = request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? request.body
          : {};
        return {
          ...(await deps.accountRuntimes.deleteWhatsAppAccount(whatsAppAccountId, {
            ...body,
            whatsAppSessionIds: providerLogout.sessionIds
          })),
          providerLogout
        };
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

function groupControlGovernorWorkbenchStatus(
  governor: GroupControlGovernorStatus | undefined,
  runtimeStatusError: { kind: string; message: string } | null
): Record<string, unknown> {
  if (!governor) {
    return {
      state: 'unavailable',
      message: runtimeStatusError?.message ?? 'The selected bot runtime has not reported group-control governor status.'
    };
  }
  const nowMs = Date.now();
  const coolingDown = (governor.cooldown?.untilMs ?? 0) > nowMs;
  return {
    state: governor.closed
      ? 'closed'
      : coolingDown
        ? 'cooldown'
        : governor.inFlight
          ? 'active'
          : governor.waiting
            ? 'waiting'
            : 'ready',
    queue: governor.queued,
    currentOperation: governor.inFlight ?? governor.waiting ?? null,
    nextDispatchAt: timestampIso(governor.nextDispatchAtMs),
    providerCooldown: governor.cooldown ? {
      active: coolingDown,
      until: timestampIso(governor.cooldown.untilMs),
      strikeCount: governor.cooldown.strikeCount,
      lastRateLimitAt: timestampIso(governor.cooldown.lastRateLimitAtMs)
    } : null,
    cooldownPersistence: governor.cooldownPersistence,
    counters: governor.counters
  };
}

function timestampIso(value: number | undefined): string | null {
  if (value === undefined || !Number.isSafeInteger(value) || value < 0) {
    return null;
  }
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function accessPermissionsModule(): OperatorConsoleModule {
  return dataModule({
    id: 'access-permissions',
    title: 'Access & Permissions',
    description: 'Bot-admin access, roles, assignments, overrides, identities, and permissions.',
    navOrder: 43,
    path: '/bot/access',
    apiPath: '/api/v1/permissions',
    renderer: 'permissions',
    navGroup: NAV_GROUPS.platform,
    navParentId: WHATSAPP_ACCOUNTS_PROVIDERS_PAGE_ID,
    navSection: NAV_SECTIONS.accountBot,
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

function groupsModule(): OperatorConsoleModule {
  return dataModule({
    id: 'groups',
    title: 'Groups & Communities',
    description: 'WhatsApp group and community inventory, parent-child relationships, live settings, and member operations.',
    navOrder: 42,
    path: '/bot/people/groups',
    apiPath: '/api/v1/groups/tree',
    renderer: 'groups',
    navGroup: NAV_GROUPS.platform,
    navParentId: WHATSAPP_ACCOUNTS_PROVIDERS_PAGE_ID,
    navSection: NAV_SECTIONS.accountBot,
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
      navOrder: 41,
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
        order: 41,
        navGroup: NAV_GROUPS.platform,
        navParentId: WHATSAPP_ACCOUNTS_PROVIDERS_PAGE_ID,
        navSection: NAV_SECTIONS.accountBot,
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
          navGroup: NAV_GROUPS.platform,
          navSection: NAV_SECTIONS.platformPlugins,
          refreshIntervalMs: 5000,
          mutation: 'durable',
          permission: 'plugin.inspect'
        },
        {
          id: 'plugin-sideload',
          title: 'Plugin Sideload',
          navLabel: 'Sideload',
          description: 'Install a plugin package from an explicit source for development or controlled operations.',
          path: '/plugins/sideload',
          apiPath: '/api/v1/plugin-store',
          renderer: 'pluginSideload',
          order: 95,
          navGroup: NAV_GROUPS.platform,
          navSection: NAV_SECTIONS.platformPlugins,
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
      server.post('/api/v1/plugins/removal/abandon', async (request) => {
        const { confirmation: _confirmation, ...input } = pluginRemovalAbandonBodySchema.parse(request.body);
        return deps.operations.abandonPluginRemovalConsumer(input);
      });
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
      server.post('/api/v1/plugins/official.send-group-history/:scopeId/preflight', async (request) =>
        deps.operations.sendGroupHistoryExportPreflight({
          ...(request.params as Record<string, unknown>),
          ...sendGroupHistoryPreflightBodySchema.parse(request.body ?? {})
        })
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
