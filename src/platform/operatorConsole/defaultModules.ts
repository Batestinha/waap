import { z } from 'zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { PluginInlineImage } from './pluginInlineImage';
import type { OperatorConsoleModule } from './moduleRegistry';
import type { OperatorConsoleNavGroup, OperatorConsoleNavSection } from './types';
import { operatorConsoleActionsForDomain } from './actionDefinitions';
import { operatorConsoleOverview } from './overviewService';
import { OperatorConsoleNotificationCenterService } from './notificationCenterService';
import { chatArchiveHtmlContentSecurityPolicy } from '../chatArchive/chatArchiveHtmlEnhancement';
import { TRAFFIC_CONTROL_LAYOUT } from './trafficPolicy';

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

const pluginRemovalAbandonBatchBodySchema = z.object({
  pluginId: z.string().trim().min(1),
  consumers: z.array(z.object({
    consumerKey: z.string().trim().min(1),
    processInstanceId: z.string().trim().min(1)
  }).strict()).min(1).max(1000),
  confirmation: z.literal('CONFIRM')
}).strict();

const pluginTrustBodySchema = z.object({
  pluginId: z.string().min(1),
  trustLevel: z.enum(['VERIFIED', 'LOCAL_DEV', 'UNSAFE'])
});

const pluginSideloadBodySchema = z.object({
  sourceKind: z.enum(['directory', 'archive', 'npm', 'git']),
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

const assistantAccountIdSchema = z.object({ accountId: z.string().min(1) });

const NAV_GROUPS = {
  platform: { id: 'platform', label: 'Platform', order: 20, icon: 'whatsapp' }
} satisfies Record<string, OperatorConsoleNavGroup>;

const NAV_SECTIONS = {
  accountBot: { id: 'account-bot', label: 'Bot', order: 40, icon: 'bot' },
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
          routeAliases: [{ path: '/runtime/remote-access' }, { path: '/runtime/secrets' }],
          title: 'Overview',
          navLabel: 'Overview',
          description: 'Operational health, attention items, and next actions for the WhatsApp bot platform.',
          path: '/operator-console/overview',
          apiPath: '/api/v1/operator-console/overview',
          renderer: 'overview',
          order: 1,
          refreshIntervalMs: 10000,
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
          rendererOptions: { preferencesApiPath: '/api/v1/operator-console/notifications/preferences', summaryApiPath: '/api/v1/operator-console/notifications/summary' },
          order: 2,
          refreshIntervalMs: 30000,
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
      server.get('/api/v1/operator-console/notifications/preferences', async () => notifications.preferences());
      server.patch('/api/v1/operator-console/notifications/preferences', async (request) => {
        const result = await notifications.updatePreferences(request.body ?? {});
        await deps.operations.auditOperatorConsoleControlChange({ auditAction: 'operator_console.notifications.preferences', controlId: 'notifications.preferences', plane: 'db-runtime-setting', storageKind: 'runtime-setting', clear: false, sensitive: false });
        return result;
      });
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
      id: 'platform-messages', title: 'Bot messages',
      description: 'Edit the bot’s platform replies, with automatic translations. Choose bot defaults or wording for one community or group.',
      path: '/runtime/messages', order: 46, renderer: 'pluginSettings' as const,
      rendererOptions: { pluginId: 'core', allowAccountDefault: true },
      navGroup: NAV_GROUPS.platform, navParentId: WHATSAPP_ACCOUNTS_PROVIDERS_PAGE_ID,
      navSection: NAV_SECTIONS.accountBot, runtimeContext: 'single-required' as const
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
      description: 'Language and chat archive settings.',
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
        ...('rendererOptions' in page ? { rendererOptions: page.rendererOptions } : {}),
        ...(page.id === 'chat-archive'
          ? {
              rendererOptions: {
                transcriptApiPath: '/api/v1/chat/archive/messages',
                chatsApiPath: '/api/v1/chat/archive/chats',
                viewApiPath: '/api/v1/chat/archive/view',
                messageLocationApiPath: '/api/v1/chat/archive/message-location',
                pageLocationApiPath: '/api/v1/chat/archive/page-location',
                mediaDownloadApiPath: '/api/v1/chat/archive/media',
                transcriptDetailApiPath: '/api/v1/chat/archive/messages/:searchDocumentId',
                exportApiPath: '/api/v1/chat/archive-export'
              }
            }
          : {}),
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
      server.get('/api/v1/language-packs/control-panel', async (request) => deps.operations.languagePackControlPanel(request.query ?? {}));
      server.get('/api/v1/language-packs/sources', async (request) => deps.operations.languagePackSources(request.query ?? {}));
      server.get('/api/v1/language-packs', async (request) => deps.operations.languagePacks(request.query ?? {}));
      server.get('/api/v1/chat/archive', async (request) => deps.operations.chatArchiveBrowse(request.query as Record<string, unknown>));
      server.get('/api/v1/chat/archive/chats', async (request) => deps.operations.chatArchiveChats(request.query));
      server.get('/api/v1/chat/archive/view', async (request) => deps.operations.chatArchiveView(request.query));
      server.get('/api/v1/chat/archive/message-location', async (request) => deps.operations.chatArchiveMessageLocation(request.query));
      server.get('/api/v1/chat/archive/page-location', async (request) => deps.operations.chatArchivePageLocation(request.query));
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
      server.post('/api/v1/plugins/official.community-events/events/:scopeId/:eventId/cancellation-cleanup/retry', async (request) =>
        deps.operations.retryOfficialEventCancellationCleanup(eventTerminateScopeContextSchema.parse({
          ...(request.params as Record<string, unknown>),
          ...(request.query as Record<string, unknown>)
        })));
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
        return deps.operations.eventsCalendarSubscriptionInfo(context);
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
        refreshIntervalMs: 10000,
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
      server.get('/api/v1/whatsapp-web/compatibility-target', async () => deps.operations.webCompatibilityTarget());
      server.put('/api/v1/whatsapp-web/compatibility-target', async (request) => deps.operations.selectWebCompatibilityTarget(request.body));
      server.get('/api/v1/whatsapp-web/settings', async () => ({ settings: await deps.whatsappWeb.getSettings() }));
      server.patch('/api/v1/whatsapp-web/settings', async (request) => deps.whatsappWeb.updateSettings(request.body ?? {}));
      server.post('/api/v1/whatsapp-web/start', async (request) => deps.whatsappWeb.start(request.body ?? {}, 'manual'));
      server.post('/api/v1/whatsapp-web/stop', async (request) => deps.whatsappWeb.stop(request.body ?? {}, 'manual'));
      server.post('/api/v1/whatsapp-web/reload', async (request) => deps.whatsappWeb.reload(request.body ?? {}));
      server.delete('/api/v1/whatsapp-web/profile', async (request) => deps.whatsappWeb.clearProfile(request.body ?? {}));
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
          title: 'Traffic policy',
          navLabel: 'Traffic policy',
          description: 'Configure read receipts, account-wide pacing, and adaptive cooldowns for WhatsApp traffic.',
          path: '/platform/whatsapp-accounts-providers/group-control-traffic',
          apiPath: '/api/v1/operator-console/controls',
          renderer: 'controls',
          controlFilter: { domains: ['whatsapp-accounts-providers'] },
          rendererOptions: TRAFFIC_CONTROL_LAYOUT,
          routeAliases: [{ path: '/platform/whatsapp-accounts-providers/group-control-status' }],
          order: 31,
          navGroup: NAV_GROUPS.platform,
          navParentId: WHATSAPP_ACCOUNTS_PROVIDERS_PAGE_ID,
          navSection: NAV_SECTIONS.accountBot,
          runtimeContext: 'single-required',
          mutation: 'durable',
          permission: 'bot.runtime.manage'
        },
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
      server.get('/api/v1/whatsapp-accounts/:whatsAppAccountId/profile-picture', async (request, reply) => {
        const { whatsAppAccountId } = whatsAppAccountIdParamsSchema.parse(request.params);
        const picture = await deps.operations.accountProfilePicture(whatsAppAccountId);
        reply.header('cache-control', 'private, max-age=300').header('x-content-type-options', 'nosniff');
        if (!picture) return reply.code(404).send({ error: 'No WhatsApp profile picture available.' });
        if (picture.etag) {
          reply.header('etag', picture.etag);
          if (request.headers['if-none-match'] === picture.etag) return reply.code(304).send();
        }
        return reply.type(picture.mimeType).send(picture.buffer);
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
      server.patch('/api/v1/runtimes/:envFile/always-on', async (request) => {
        const { envFile } = envFileParamsSchema.parse(request.params);
        const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(request.body);
        const state = await deps.accountRuntimes.setAutoRecoverEnabled(decodeURIComponent(envFile), enabled);
        await deps.operations.auditOperatorConsoleControlChange({
          auditAction: enabled ? 'operator_console.runtime.always_on_enabled' : 'operator_console.runtime.always_on_disabled',
          controlId: 'runtime.always-on', plane: 'db-runtime-setting', storageKind: 'runtime-binding',
          runtimeBindingId: state.runtimeBindingId, clear: !enabled, sensitive: false
        });
        return state;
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
        const query = request.query as { filter?: string | undefined; scopeId?: string | undefined; runtimeBindingId?: string | undefined; locale?: string | undefined };
        return deps.operations.permissionsView({
          runtimeBindingId: runtimeBindingQuerySchema.parse(query).runtimeBindingId,
          ...(query.filter ? { filter: query.filter } : {}),
          ...(query.scopeId ? { scopeId: query.scopeId } : {}),
          ...(query.locale ? { locale: query.locale } : {})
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
      server.get('/api/v1/whatsapp/native-controls/operations/:operationId', async (request) =>
        deps.operations.nativeControlOperation({
          ...(request.params as { operationId: string }),
          ...(request.query as { runtimeBindingId?: string | undefined })
        })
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
        apiPath: '/api/v1/scopes/list',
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
      server.get('/api/v1/scopes/list', async (request) => deps.operations.scopesList(request.query ?? {}));
      server.get('/api/v1/scopes/detail', async (request) => deps.operations.scopeConsoleDetail(request.query ?? {}));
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
          order: 20,
          navGroup: NAV_GROUPS.platform,
          rendererOptions: {
            sideload: { apiPath: '/api/v1/plugins/sideload', label: 'Sideload', permission: 'plugin.install', queryKey: 'sideload' },
            updates: { policyPath: '/api/v1/plugins/update-policy', updateAllPath: '/api/v1/plugins/update-all', permission: 'plugin.update' }
          },
          routeAliases: [{ path: '/plugins/sideload', search: '?sideload=1' }],
          refreshIntervalMs: 5000,
          mutation: 'durable',
          permission: 'plugin.inspect'
        },
      ]
    },
    registerRoutes(server, deps) {
      server.get('/api/v1/plugin-store', async (request) => deps.operations.pluginStoreOverview(optionalRuntimeBindingQuerySchema.parse(request.query ?? {})));
      server.get('/api/v1/plugin-store/installed', async (request) => deps.operations.installedPluginsOverview(request.query ?? {}));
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
      server.get('/api/v1/plugins/update-policy', async () => deps.operations.pluginUpdatePolicy());
      server.post('/api/v1/plugins/update-policy', async request => deps.operations.configurePluginUpdates(z.union([
        z.object({ enabled: z.boolean() }).strict(),
        z.object({ pluginId: z.string().trim().min(1).max(200), exempt: z.boolean() }).strict()
      ]).parse(request.body)));
      server.post('/api/v1/plugins/update-all', async (_request, reply) => reply.code(202).send(await deps.operations.updateAllPlugins()));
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
      server.post('/api/v1/plugins/removal/abandon-batch', async (request) => {
        const { confirmation: _confirmation, ...input } = pluginRemovalAbandonBatchBodySchema.parse(request.body);
        return deps.operations.abandonPluginRemovalConsumers(input);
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
      server.get('/api/v1/plugins/official.onboarding/:scopeId/editions', async request => {
        const { scopeId } = sendGroupHistoryScopeParamsSchema.parse(request.params);
        return deps.operations.updateEdition({ scopeId, operation: 'inspect' }, runtimeBindingQuerySchema.parse(request.query));
      });
      server.post('/api/v1/plugins/official.onboarding/:scopeId/editions', async request => {
        const { scopeId } = sendGroupHistoryScopeParamsSchema.parse(request.params);
        const body = z.object({ operation: z.enum(['save', 'dismiss', 'publish']), revision: z.number().int().nonnegative(),
          audience: z.number().int().nonnegative().optional(), body: z.string().max(3000).optional() }).strict().parse(request.body);
        return deps.operations.updateEdition({ ...body, scopeId }, runtimeBindingQuerySchema.parse(request.query));
      });
      server.get('/api/v1/plugins/official.onboarding/:scopeId/members', async request => {
        const { scopeId } = sendGroupHistoryScopeParamsSchema.parse(request.params);
        return deps.operations.onboardingMembers({ scopeId, operation: 'inspect' }, runtimeBindingQuerySchema.parse(request.query));
      });
      server.post('/api/v1/plugins/official.onboarding/:scopeId/members', async request => {
        const { scopeId } = sendGroupHistoryScopeParamsSchema.parse(request.params);
        const body = z.discriminatedUnion('operation', [
          z.object({ operation: z.literal('startCatchUp'), count: z.number().int().positive() }).strict(),
          z.object({ operation: z.literal('stopCatchUp') }).strict(),
          z.object({ operation: z.literal('resend'), identityId: z.string().min(1).max(200) }).strict()
        ]).parse(request.body);
        return deps.operations.onboardingMembers({ ...body, scopeId }, runtimeBindingQuerySchema.parse(request.query));
      });
      server.get('/api/v1/plugins/official.send-group-history/:scopeId/preparation', async (request) =>
        deps.operations.sendGroupHistoryPreparationState(sendGroupHistoryScopeContextSchema.parse({
          ...(request.params as Record<string, unknown>),
          ...(request.query as Record<string, unknown>)
        }))
      );
      server.post('/api/v1/plugins/official.send-group-history/:scopeId/send', async request => {
        const { scopeId } = sendGroupHistoryScopeParamsSchema.parse(request.params);
        const body = z.object({ chatId: z.string().trim().regex(/^[^\s@]+@g\.us$/u),
          recipientWid: z.string().trim().regex(/^\d{6,20}@(c\.us|lid)$/u), requestId: z.string().uuid(), confirm: z.literal(true) }).strict().parse(request.body);
        return deps.operations.sendCourierArchive({ scopeId, chatId: body.chatId, recipientWids: [body.recipientWid], requestId: body.requestId },
          runtimeBindingQuerySchema.parse(request.query));
      });
      server.post('/api/v1/plugins/official.send-group-history/:scopeId/preflight', async (request) =>
        deps.operations.sendGroupHistoryExportPreflight({
          ...(request.params as Record<string, unknown>),
          ...sendGroupHistoryPreflightBodySchema.parse(request.body ?? {})
        })
      );
      // The shared route for plugin console operations: any declared operator operation by name, no plugin code here.
      // The payload is the query fields, plus the JSON body on POST, plus the scope from the path; it keeps
      // runtimeBindingId (query or body), which selects the runtime and which plugins check against their host.
      // GET reaches read operations only. A plugin declares ids such as `?eventId=:eventId` in its endpoints.
      const pluginOperationParams = z.object({ pluginId: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,120}$/u),
        scopeId: z.string().trim().min(1).max(160), operation: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,79}$/u) });
      const pluginOperationRequest = (request: FastifyRequest, withBody: boolean) => {
        const { pluginId, scopeId, operation } = pluginOperationParams.parse(request.params);
        const query = z.record(z.string().max(2000)).parse(request.query ?? {});
        const body = withBody ? z.record(z.unknown()).parse(request.body ?? {}) : {};
        for (const [key, value] of Object.entries(query)) {
          if (key in body && body[key] !== value) throw Object.assign(new Error(`${key} differs between the query and the body.`), { statusCode: 400 });
        }
        const fields: Record<string, unknown> = { ...query, ...body };
        if ('scopeId' in fields && fields.scopeId !== scopeId) throw Object.assign(new Error('The scope is given by the path.'), { statusCode: 400 });
        const { runtimeBindingId } = runtimeBindingQuerySchema.parse(fields);
        return { pluginId, operation, payload: { ...fields, scopeId, runtimeBindingId }, runtime: { runtimeBindingId } };
      };
      server.get('/api/v1/plugins/:pluginId/:scopeId/operations/:operation', async request => {
        const { runtime, ...input } = pluginOperationRequest(request, false);
        return deps.operations.pluginOperation({ ...input, access: 'read' }, runtime);
      });
      server.post('/api/v1/plugins/:pluginId/:scopeId/operations/:operation', async request => {
        const { runtime, ...input } = pluginOperationRequest(request, true);
        return deps.operations.pluginOperation(input, runtime);
      });
      // Thumbnails: the plugin's stored file by media id, with no plugin code on the request path.
      server.get('/api/v1/plugins/:pluginId/staged-media/:mediaId', async (request, reply) =>
        sendInlineImage(request, reply, await deps.operations.pluginStagedImage({
          ...(request.params as Record<string, unknown>),
          ...(request.query as Record<string, unknown>)
        }))
      );
      server.get('/api/v1/plugins/official.nl-assistant/accounts', async () =>
        deps.operations.assistantAccounts.list()
      );
      server.post('/api/v1/plugins/official.nl-assistant/accounts', async (request) =>
        deps.operations.assistantAccounts.create(request.body)
      );
      server.put('/api/v1/plugins/official.nl-assistant/accounts/order', async (request) =>
        deps.operations.assistantAccounts.reorder(request.body)
      );
      server.put('/api/v1/plugins/official.nl-assistant/accounts/budget', async (request) =>
        deps.operations.assistantAccounts.setBudget(request.body)
      );
      server.patch('/api/v1/plugins/official.nl-assistant/accounts/:accountId', async (request) =>
        deps.operations.assistantAccounts.update(assistantAccountIdSchema.parse(request.params).accountId, request.body)
      );
      server.delete('/api/v1/plugins/official.nl-assistant/accounts/:accountId', async (request) =>
        deps.operations.assistantAccounts.remove(assistantAccountIdSchema.parse(request.params).accountId)
      );
      server.get('/api/v1/plugins/official.nl-assistant/accounts/:accountId/models', async (request) =>
        deps.operations.assistantAccounts.models(assistantAccountIdSchema.parse(request.params).accountId)
      );
      server.post('/api/v1/plugins/official.nl-assistant/accounts/:accountId/login', async (request) =>
        deps.operations.assistantAccounts.startLogin(assistantAccountIdSchema.parse(request.params).accountId)
      );
      server.get('/api/v1/plugins/official.nl-assistant/accounts/:accountId/login', async (request) =>
        deps.operations.assistantAccounts.loginState(assistantAccountIdSchema.parse(request.params).accountId)
      );
      server.post('/api/v1/plugins/official.nl-assistant/accounts/:accountId/login/code', async (request) =>
        deps.operations.assistantAccounts.submitLoginCode(assistantAccountIdSchema.parse(request.params).accountId, request.body)
      );
      server.delete('/api/v1/plugins/official.nl-assistant/accounts/:accountId/login', async (request) =>
        deps.operations.assistantAccounts.cancelLogin(assistantAccountIdSchema.parse(request.params).accountId)
      );
      server.post('/api/v1/plugins/official.nl-assistant/accounts/:accountId/test', async (request) =>
        deps.operations.assistantAccounts.test(assistantAccountIdSchema.parse(request.params).accountId)
      );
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

/** Sends a validated plugin image for inline display, cached by its content hash. */
function sendInlineImage(request: FastifyRequest, reply: FastifyReply, image: PluginInlineImage) {
  const etag = `"${image.sha256}"`;
  reply.header('Cache-Control', 'private, max-age=86400');
  reply.header('ETag', etag);
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Cross-Origin-Resource-Policy', 'same-origin');
  reply.header('Referrer-Policy', 'no-referrer');
  if (request.headers['if-none-match'] === etag) return reply.code(304).send();
  reply.header('Content-Disposition', `inline; filename="${image.filename}"`);
  reply.type(image.mimeType);
  return reply.send(image.buffer);
}
