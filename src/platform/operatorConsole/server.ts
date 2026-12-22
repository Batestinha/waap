import { WORKSPACE_ORDER_BODY_LIMIT, WORKSPACE_ORDER_PATH, workspaceOrderBodySchema, type OperatorWorkspaceOrderService } from './workspaceOrder';
import { APPEARANCE_BODY_LIMIT, APPEARANCE_PATH, parseAppearancePatch, profileSchema, type OperatorAppearanceService } from './appearance';
import { isPlatformTransportSetting } from '../config/configModel';
import type { PluginIntegrationSection, PluginTextVariableSetOffer } from '../pluginRuntime/manager/pluginIntegrationSettings';
import type { Readable } from 'node:stream';
import { WHATSAPP_WEB_FILE_LIMIT } from './whatsappWebFiles';
import { OPERATOR_UPLOAD_LIMIT } from './operatorAttachmentStore';
import { createOperatorLinkPreview } from './operatorLinkPreview';
import { OperatorConsoleNotificationCenterService } from './notificationCenterService';
import { machineReadApiAllowed, machineReadManifest, machineReadPluginStore, machineReadablePlugins } from './machineRead';
import { TRAFFIC_PRESET_ACTION } from './trafficPolicy';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { CHAT_EVENT_STREAM_PATH, createChatEventStream } from './chatEventStream';
import type { ChatEventSubscriber } from '../chatEvents/chatEvents';
import type { OperatorConsoleConfig, OperatorConsoleFrontendStatus } from './types';
import {
  OperatorConsoleAuthenticationError,
  type OperatorConsoleAuthProvider,
  type OperatorConsolePrincipal
} from './authProvider';
import { OperatorConsoleAccountRuntimeService } from './accountRuntimeService';
import { OperatorConsoleOperationsService } from './operationsService';
import { OperatorConsoleModuleRegistry } from './moduleRegistry';
import { flattenValidationIssues, validationIssuesSummary } from './validationIssues';
import { ControlCatalogService } from './controlCatalog';
import type { ControlDescriptor } from './controlCatalog';
import { OperatorConsoleWhatsAppLinkService } from './whatsappLinkService';
import { OperatorConsoleWhatsAppWebSessionService } from './whatsappWebSessionService';
import { OperatorConsolePluginPageService, type OperatorConsolePluginPageProvider } from './pluginPageService';
import type { OperatorConsoleNotificationCenterProvider } from './notificationCenterService';

const operatorConsoleActionParamsSchema = z.object({
  actionId: z.string().min(1)
});

const operatorConsoleActionBodySchema = z.object({
  envFile: z.string().trim().min(1).optional()
}).passthrough();

const operatorConsoleControlParamsSchema = z.object({
  id: z.string().min(1)
});

const operatorConsoleControlQuerySchema = z.object({
  runtimeBindingId: z.string().min(1).optional(),
  profileId: z.string().min(1).optional(),
  pluginId: z.string().trim().min(1).max(160).optional()
});
const operatorConsoleTextTranslationFlushSchema = z.object({
  runtimeBindingId: z.string().min(1).optional(),
  profileId: z.string().min(1).optional(),
  retryNow: z.boolean().optional()
}).strict();

const FRONTEND_BUILD_METADATA_FILE = 'operator-console-build.json';
const FRONTEND_BUILD_REQUEST_HEADER = 'x-operator-console-frontend-build-id';
const FRONTEND_BUILD_RESPONSE_HEADER = 'x-operator-console-served-frontend-build-id';
const FRONTEND_STALE_RESPONSE_HEADER = 'x-operator-console-frontend-stale';
const CONTROL_READ_BATCH_SIZE = 4;
const CONTROL_READ_CONCURRENCY = 2;
const CONTROL_READ_SUCCESS_TTL_MS = 30_000;
const CONTROL_READ_CACHE_MAX_ENTRIES = 16;

type OperatorConsoleControlQuery = z.infer<typeof operatorConsoleControlQuerySchema>;
type OperatorConsoleControlValue = Awaited<ReturnType<ControlCatalogService['controlValue']>>;

import { cloudFlowBinding } from '../transport/cloudFlows';
import { composerCapabilities, nativeCapabilityCatalog } from '../whatsappControls/nativeCapabilityCatalog';
import { registerCloudFlowRoutes, cloudFlowWebhookPath } from './cloudFlowRoutes';
import type { PrimaryDeviceOnboardingService } from './primaryDeviceOnboarding';
import type { PrimaryDeviceManagementService } from './primaryDeviceManagement';
import type { DovecoteManagementService } from './dovecoteManagement';

export interface OperatorConsoleServerDeps {
  config: OperatorConsoleConfig;
  auth: OperatorConsoleAuthProvider;
  accountRuntimes: OperatorConsoleAccountRuntimeService;
  operations: OperatorConsoleOperationsService;
  registry: OperatorConsoleModuleRegistry;
  appearance?: OperatorAppearanceService | undefined;
  workspaceOrder?: OperatorWorkspaceOrderService | undefined;
  whatsappLinks?: OperatorConsoleWhatsAppLinkService | undefined;
  whatsappWeb?: OperatorConsoleWhatsAppWebSessionService | undefined;
  chatEvents?: ChatEventSubscriber | undefined;
  controlCatalog?: ControlCatalogService | undefined;
  pluginPages?: OperatorConsolePluginPageProvider | undefined;
  notifications?: OperatorConsoleNotificationCenterProvider | undefined;
  primaryDeviceOnboarding?: PrimaryDeviceOnboardingService | null | undefined;
  primaryDevice?: PrimaryDeviceManagementService | null | undefined;
  dovecote?: DovecoteManagementService | null | undefined;
}

export function createOperatorConsoleServer(deps: OperatorConsoleServerDeps): FastifyInstance {
  const server = fastify({
    logger: false,
    bodyLimit: deps.config.maxBodyBytes
  });
  const staticRoot = path.join(deps.config.repoRoot, 'dist', 'operator-console-client');
  const frontendBuild = readFrontendBuildMetadata(staticRoot);
  const catalog = deps.controlCatalog ?? new ControlCatalogService(
    deps.config,
    undefined,
    undefined,
    { operations: deps.operations }
  );
  const controlReads = createControlReadCoordinator(catalog);
  const whatsappLinks = deps.whatsappLinks ?? new OperatorConsoleWhatsAppLinkService(deps.config, deps.accountRuntimes);
  const whatsappWeb = deps.whatsappWeb ?? new OperatorConsoleWhatsAppWebSessionService(deps.config);
  const chatEventStream = deps.chatEvents && createChatEventStream(deps.chatEvents);
  server.addHook('preClose', async () => { chatEventStream?.close(); });
  const pluginPages = deps.pluginPages ?? new OperatorConsolePluginPageService();
  const notifications = deps.notifications ?? new OperatorConsoleNotificationCenterService({ accountRuntimes: deps.accountRuntimes, operations: deps.operations });
  // 12-09: saved text is translated in the background once editing pauses; a finished translation changes stored settings.
  catalog.onBackgroundChange?.(() => controlReads.invalidate());
  server.addHook('onReady', async () => { deps.notifications?.start?.(); deps.operations.startMaintenance?.(); void catalog.startBackgroundWork?.(); });
  server.addHook('onClose', async () => { await deps.notifications?.stop?.(); await deps.operations.stopMaintenance?.(); catalog.stopBackgroundWork?.(); });
  const authenticatedPrincipals = new WeakMap<FastifyRequest, OperatorConsolePrincipal>();
  const linkPreview = createOperatorLinkPreview();

  server.addHook('onRequest', async (request, reply) => {
    const requestOrigin = deps.auth.originForHost(request.headers.host);
    if (!requestOrigin) {
      return reply.code(400).send({ error: 'Untrusted request host.' });
    }
    if (request.routeOptions.url === cloudFlowWebhookPath && (request.method === 'POST' || request.method === 'GET')) return;
    const brokerRoute = deps.auth.browserAuthRoute(request);
    assertTrustedOrigin(request, requestOrigin, {
      allowCrossSiteNavigation:
        brokerRoute?.allowCrossSiteNavigation === true || !request.url.startsWith('/api/')
    });
    if (brokerRoute) {
      if (brokerRoute.requiresCsrf) {
        deps.auth.requireCsrf(request);
      }
      if (brokerRoute.signsOut) {
        whatsappWeb.disconnectSession(deps.auth.viewerSessionKey(request));
      }
      return;
    }
    if (!request.url.startsWith('/api/')) {
      return;
    }
    try {
      const principal = await deps.auth.authenticateRequest(request);
      if (isMutationRequest(request)) {
        deps.auth.requireCsrf(request);
      }
      authenticatedPrincipals.set(request, principal);
      const pathname = new URL(request.url, requestOrigin).pathname;
      if (!principalAllowsApi(principal, request.method, pathname)) {
        return reply.code(403).send({ error: 'Machine browser reader cannot access this API.' });
      }
      if (principal.authorizationKind === 'machine-e2e' && !principal.permissions.full) {
        if (pathname === '/api/v1/operator-console/session') return reply.send(principal);
        if (pathname === APPEARANCE_PATH) return;
        if (pathname === '/api/v1/operator-console/manifest') {
          const readable = deps.config.machineReadRuntimeBindingId
            ? machineReadablePlugins(await deps.operations.pluginStoreOverview({ runtimeBindingId: deps.config.machineReadRuntimeBindingId }))
            : new Set<string>();
          return reply.send(machineReadManifest(deps.registry.manifest(deps.config,
            await pluginPages.moduleManifests(), frontendStatusForRequest(frontendBuild, request)), readable));
        }
        if (pathname === '/api/v1/health') return reply.send({ ok: true, service: 'operator-console' });
        const runtimeBindingId = deps.config.machineReadRuntimeBindingId;
        if (!runtimeBindingId) return reply.code(503).send({ error: 'Machine browser reader is not bound to a runtime.' });
        if (pathname === '/api/v1/runtime-context') {
          const state = await deps.accountRuntimes.runtimeContext();
          const bot = state.bots.find((candidate) => candidate.runtimeBindingId === runtimeBindingId);
          if (!bot) return reply.code(503).send({ error: 'Machine browser reader runtime is unavailable.' });
          return reply.send({ bots: [{ runtimeBindingId, label: bot.label, running: bot.running }],
            counts: { total: 1, running: bot.running ? 1 : 0 } });
        }
        if (pathname === '/api/v1/permissions') {
          const query = z.object({ runtimeBindingId: z.string() }).safeParse(request.query);
          if (!query.success || query.data.runtimeBindingId !== runtimeBindingId) {
            return reply.code(403).send({ error: 'Machine browser reader runtime mismatch.' });
          }
          return reply.send(await deps.operations.machineReadRoles(runtimeBindingId));
        }
        if (pathname === '/api/v1/scopes/list') return reply.send([]);
        if (pathname === '/api/v1/plugin-store') {
          const query = z.object({ profileId: z.string().min(1).max(160).optional(), pluginId: z.string().min(1).max(160).optional() }).parse(request.query);
          return reply.send(machineReadPluginStore(await deps.operations.pluginStoreOverview({ runtimeBindingId }), query.profileId, query.pluginId));
        }
      }
    } catch (error) {
      if (error instanceof OperatorConsoleAuthenticationError) {
        return reply.code(error.statusCode).send({ error: error.message, ...('code' in error && error.code ? { code: error.code } : {}) });
      }
      throw error;
    }
  });
  const pluginIdSchema = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,120}$/u);
  const extensionIdSchema = z.string().min(1).max(80);
  const extensionPath = z.object({ pluginId: pluginIdSchema, extensionId: extensionIdSchema });
  const extensionsRoute = '/api/v1/operator-console/plugins/:pluginId/extensions/:extensionId';
  for (const route of [extensionsRoute, '/api/v1/operator-console/plugins/:pluginId/tools/:extensionId']) {
    server.get(route + '/targets', request => {
      const { pluginId, extensionId } = extensionPath.parse(request.params);
      return deps.operations.availablePluginExtensionTargets(pluginId, extensionId, request.query);
    });
  }
  server.get(extensionsRoute + '/controls', async (request, reply) => {
    if (!requireAuthenticatedPrincipal(authenticatedPrincipals, request).permissions.full) return reply.code(403).send();
    const { pluginId, extensionId } = extensionPath.parse(request.params);
    return { controls: await deps.operations.installationExtensions.controls(pluginId, extensionId) };
  });
  const installationOperation = z.object({ pluginId: pluginIdSchema, operation: z.string().regex(/^[a-zA-Z0-9_-]+$/u).max(80) });
  const installationContext = z.object({
    consoleExtension: extensionIdSchema,
    target: z.literal('installation'),
    targetId: z.literal('installation')
  }).passthrough();
  server.route({
    method: ['GET', 'POST'],
    url: '/api/v1/plugins/:pluginId/installation/operations/:operation',
    handler(request, reply) {
      const principal = requireAuthenticatedPrincipal(authenticatedPrincipals, request);
      if (!principal.permissions.full) return reply.code(403).send();
      const { pluginId, operation } = installationOperation.parse(request.params);
      const { consoleExtension, target, targetId, ...query } = installationContext.parse(z.record(z.string().max(2000)).parse(request.query));
      const readOnly = request.method !== 'POST';
      const fields = readOnly ? query : z.record(z.unknown()).parse(request.body ?? {});
      const { runtimeBindingId, ...input } = fields;
      return deps.operations.installationExtensions.invoke(pluginId, consoleExtension, operation, input, principal.operatorId, readOnly);
    }
  });
  server.get('/api/v1/operator-console/statistics', request => {
    const principal = requireAuthenticatedPrincipal(authenticatedPrincipals, request);
    return deps.operations.statistics.report(request.query, principal.permissions.full);
  });
  server.get('/api/v1/bots', (request, reply) => {
    if (!requireAuthenticatedPrincipal(authenticatedPrincipals, request).permissions.full) return reply.code(403).send();
    const query = request.query as { view?: string };
    if (query.view === 'legacy-voices') {
      const { after } = z.object({ after: z.string().max(160).optional() }).parse(query);
      return deps.operations.botDirectory.pendingVoices(after);
    }
    return deps.operations.botDirectory.read();
  });
  // Profile edits carry up to 500,000 base64 characters plus the data URL and JSON fields.
  server.post('/api/v1/bots', { bodyLimit: 512 * 1024 }, async (request, reply) => {
    const principal = requireAuthenticatedPrincipal(authenticatedPrincipals, request);
    if (!principal.permissions.full) return reply.code(403).send();
    const body = request.body as Record<string, unknown> | null;
    await deps.operations.auditOperatorConsoleSystemAction('operator_console.bot_directory.requested', {
      operatorPrincipalId: principal.operatorId,
      ...Object.fromEntries(['action','botId','profileId','surface','pluginId','accountId','operation','unitId','via'].flatMap(field =>
        typeof body?.[field] === 'string' ? [[field, body[field].slice(0, 120)]] : []))
    });
    if (body?.action === 'repair') return deps.operations.botDirectory.repair(body, deps.operations);
    return deps.operations.botDirectory.change(request.body, principal.operatorId);
  });
  const personalityEndpoint = '/api/v1/plugins/official.nl-assistant/:unitId/personality';
  const personalityContext = (request: FastifyRequest) => ({
    ...z.object({ unitId: z.string().trim().min(1) }).parse(request.params),
    ...z.object({ runtimeBindingId: z.string().trim().min(1) }).parse(request.query)
  });
  server.get('/api/v1/plugins/official.nl-assistant/:profileId/personality/units', request => {
    const { runtimeBindingId } = z.object({ runtimeBindingId: z.string().trim().min(1) }).parse(request.query);
    const { profileId } = z.object({ profileId: z.string().trim().min(1) }).parse(request.params);
    return deps.operations.assistantPersonality.units(runtimeBindingId, profileId);
  });
  server.get(personalityEndpoint, request => {
    const context = personalityContext(request);
    if (request.query && typeof request.query === 'object' && 'practice' in request.query) {
      return deps.operations.assistantPersonality.evidence(context, request.query);
    }
    return deps.operations.assistantPersonality.state(context);
  });
  server.post(personalityEndpoint, request => deps.operations.assistantPersonality.preview(personalityContext(request), request.body));
  server.patch(personalityEndpoint, request => deps.operations.assistantPersonality.update(personalityContext(request),
    request.body, requireAuthenticatedPrincipal(authenticatedPrincipals, request).operatorId));

  server.get('/api/v1/providers/native-coverage',(request,reply)=>{
    if(!requireAuthenticatedPrincipal(authenticatedPrincipals,request).permissions.full)return reply.code(403).send();
    const inventory=JSON.parse(readFileSync(path.join(deps.config.repoRoot,'ops/native-provider-inventory.json'),'utf8'));
    return {ranking:inventory.ranking,trios:inventory.trios,retained:inventory.retained};
  });
  server.get('/api/v1/whatsapp/native-capabilities', async (request,reply) => {
    if(!requireAuthenticatedPrincipal(authenticatedPrincipals,request).permissions.full) return reply.code(403).send();
    const {runtimeBindingId,language,chatId}=z.object({runtimeBindingId:z.string().min(1),chatId:z.string().min(1).optional(),language:z.enum(['en','pt']).default('en')}).parse(request.query);
    const [account, hasCloudBinding] = await Promise.all([
      deps.operations.verifiedAccountApp(runtimeBindingId).catch(() => ({ appType: 'unknown' })),
      chatId ? false : cloudFlowBinding(runtimeBindingId).then(() => true, () => false)
    ]);
    const controls = nativeCapabilityCatalog(language, {
      appType: account.appType, cloudConfigured: hasCloudBinding && account.appType === 'business'
    });
    if (!chatId) return {controls};
    const caps=await deps.operations.operatorCapabilities({runtimeBindingId,chatId});
    return { controls: composerCapabilities(controls, caps, chatId, language) };
  });
  registerCloudFlowRoutes(server, {
    fullAccess: req => requireAuthenticatedPrincipal(authenticatedPrincipals, req).permissions.full,
    account:(id,refresh)=>deps.operations.verifiedAccountApp(id,refresh),
    auditFor: req => {
      const operatorPrincipalId=requireAuthenticatedPrincipal(authenticatedPrincipals,req).operatorId;
      return event=>deps.operations.auditOperatorConsoleSystemAction('operator_console.cloud_flow.requested',{...event,operatorPrincipalId});
    }
  });
  server.post('/api/v1/whatsapp/account-operations', async (request, reply) => {
    const principal = requireAuthenticatedPrincipal(authenticatedPrincipals, request);
    if (!principal.permissions.full) return reply.code(403).send({error:'Account operator access is required.'});
    reply.header('cache-control','no-store');
    return deps.operations.operatorNativeAccount(request.body, principal.operatorId);
  });
  server.post('/api/v1/whatsapp/group-join',request => deps.operations.operatorJoinGroup(request.body,requireAuthenticatedPrincipal(authenticatedPrincipals,request).operatorId));
  server.get('/api/v1/whatsapp/capabilities', request => deps.operations.operatorCapabilities(request.query));
  server.get('/api/v1/operator-console/units', (request, reply) => {
    const principal = requireAuthenticatedPrincipal(authenticatedPrincipals, request);
    if (!principal.permissions.full) return reply.code(403).send();
    reply.header('cache-control', 'no-store');
    return deps.operations.unitMenu(request.query, principal.operatorId);
  });
  server.get('/api/v1/whatsapp/message-search', (request, reply) => {
    const principal = requireAuthenticatedPrincipal(authenticatedPrincipals, request);
    if (!principal.permissions.full) return reply.code(403).send({ error: 'Operator access is required.' });
    reply.header('cache-control', 'no-store');
    return deps.operations.operatorMessageSearch(request.query);
  });
  server.get('/api/v1/whatsapp/message-menu',request=>deps.operations.operatorMessageMenu(request.query));
  server.get('/api/v1/whatsapp/sticker-send', request => deps.operations.operatorStickerSendOffer(request.query, requireAuthenticatedPrincipal(authenticatedPrincipals, request).operatorId));
  server.post('/api/v1/whatsapp/sticker-send', request => deps.operations.operatorStickerSend(request.body, requireAuthenticatedPrincipal(authenticatedPrincipals, request).operatorId));
  server.get('/api/v1/whatsapp/quick-replies', request => deps.operations.operatorQuickReplies(request.query));
  server.get('/api/v1/whatsapp/stickers/recent', request =>
    deps.operations.operatorRecentStickers(request.query, requireAuthenticatedPrincipal(authenticatedPrincipals, request).operatorId));
  server.get('/api/v1/whatsapp/stickers/favorites',request=>deps.operations.operatorFavoriteStickers(request.query));
  server.get('/api/v1/whatsapp/stickers/favorites/:stickerId/image',async(request,reply)=>{
    const image=await deps.operations.operatorFavoriteStickerImage({...request.query as object,...request.params as object});
    if (image.cacheHit) reply.header('x-favorite-sticker-cache', 'hit');
    return reply.header('cache-control', 'private, max-age=31536000, immutable')
      .header('vary', 'Cookie, Authorization').type(image.mimeType).send(image.buffer);
  });
  server.post('/api/v1/whatsapp/stickers/favorites/:stickerId/attachment',request=>deps.operations.operatorFavoriteStickerAttachment({...request.body as object,...request.params as object}));
  server.get('/api/v1/whatsapp/contact-access',request=>deps.operations.operatorContactAccessDetail(request.query));
  server.get('/api/v1/whatsapp/contacts', request => deps.operations.operatorContacts(request.query));
  server.post('/api/v1/whatsapp/contact-actions', request => deps.operations.operatorContactAction(request.body,requireAuthenticatedPrincipal(authenticatedPrincipals,request).operatorId));
  server.post('/api/v1/whatsapp/chat-actions', request => deps.operations.operatorChatAction(request.body,requireAuthenticatedPrincipal(authenticatedPrincipals,request).operatorId));
  server.post('/api/v1/whatsapp/messages', request => deps.operations.operatorSend(request.body,requireAuthenticatedPrincipal(authenticatedPrincipals,request).operatorId));
  server.post('/api/v1/whatsapp/link-preview', request =>
    linkPreview(request.body, requireAuthenticatedPrincipal(authenticatedPrincipals, request).operatorId));
  server.get('/api/v1/operator-console/choices', (request,reply)=>{
    reply.header('cache-control','no-store');
    return deps.operations.operatorChoices(requireAuthenticatedPrincipal(authenticatedPrincipals,request).operatorId);
  });
  server.put('/api/v1/operator-console/choices',request=>
    deps.operations.operatorChoices(requireAuthenticatedPrincipal(authenticatedPrincipals,request).operatorId,request.body));
  server.get('/api/v1/whatsapp/composer-draft', (request, reply) => {
    reply.header('cache-control', 'no-store');
    return deps.operations.operatorComposerDraft(request.query, requireAuthenticatedPrincipal(authenticatedPrincipals, request).operatorId);
  });
  server.put('/api/v1/whatsapp/composer-draft', request =>
    deps.operations.saveOperatorComposerDraft(request.body, requireAuthenticatedPrincipal(authenticatedPrincipals, request).operatorId));
  const chatNotificationPreferencesPath = '/api/v1/operator-console/chat-notification-preferences';
  const chatNotificationOwner = (request: FastifyRequest) => {
    const principal = requireAuthenticatedPrincipal(authenticatedPrincipals, request);
    return JSON.stringify([principal.provider, principal.operatorId]);
  };
  server.get(chatNotificationPreferencesPath, request =>
    deps.operations.operatorChatNotificationPreferences(chatNotificationOwner(request)));
  server.patch(chatNotificationPreferencesPath, { bodyLimit: 512 }, request =>
    deps.operations.operatorChatNotificationPreferences(chatNotificationOwner(request), request.body ?? {}));
  server.post('/api/v1/whatsapp/composer-presence', request => deps.operations.operatorComposerPresence(request.body));
  server.get('/api/v1/whatsapp/presence', request => deps.operations.operatorChatPresence(request.query));
  server.post('/api/v1/whatsapp/presence', request => deps.operations.operatorChatPresence(request.body, true));
  server.get('/api/v1/whatsapp/opening-unread', request => deps.operations.operatorOpeningUnread(request.query));
  server.get('/api/v1/whatsapp/incoming-notice', request => deps.operations.operatorIncomingNotice(request.query));
  server.get('/api/v1/whatsapp/delivery', request =>
    deps.operations.operatorDelivery(request.query, requireAuthenticatedPrincipal(authenticatedPrincipals, request).operatorId));
  server.post('/api/v1/whatsapp/delivery/retry', request =>
    deps.operations.operatorRetryDelivery(request.body, requireAuthenticatedPrincipal(authenticatedPrincipals, request).operatorId));
  server.addContentTypeParser('application/octet-stream', (_request,payload,done) => done(null,payload));
  server.post('/api/v1/whatsapp/attachments',{bodyLimit:OPERATOR_UPLOAD_LIMIT},request => deps.operations.operatorUpload(request.query,request.body as Readable));
  server.get('/api/v1/whatsapp/attachments/:attachmentId', async (request, reply) => {
    const file = await deps.operations.operatorAttachmentContent({ ...request.query as object, ...request.params as object });
    return reply.type(file.mimeType).header('x-content-type-options', 'nosniff').header('content-security-policy', "default-src 'none'").header('content-disposition', file.disposition).send(file.stream);
  });
  server.get('/api/v1/operator-console/message-attachments', request => deps.operations.messageAttachments(request.query));
  server.put('/api/v1/operator-console/message-attachments', request => deps.operations.saveMessageAttachments(request.body));
  server.get('/api/v1/operator-console/template-mentions', async request => deps.operations.templateMentions(request.query));
  server.get('/api/v1/operator-console/chat-surfaces', request => deps.operations.chatSurfaces(request.query));
  server.get('/api/v1/operator-console/chat-surfaces/detail', request => deps.operations.chatSurfaceDetail(request.query));
  server.get('/api/v1/operator-console/chat-surfaces/draft-options', request => deps.operations.chatDraftOptions(request.query));
  server.post('/api/v1/operator-console/chat-surfaces/draft', async (request, reply) => {
    if (!requireAuthenticatedPrincipal(authenticatedPrincipals, request).permissions.full) {
      return reply.code(403).send({ error: 'Operator access is required to prepare a draft.' });
    }
    return deps.operations.prepareChatDraft(request.body);
  });


  server.addHook('onSend', async (request, reply, payload) => {
    if (request.url.startsWith('/api/')) {
      reply.header('Cache-Control', 'no-store');
      const frontend = frontendStatusForRequest(frontendBuild, request);
      if (frontend.buildId) {
        reply.header(FRONTEND_BUILD_RESPONSE_HEADER, frontend.buildId);
      }
      if (frontend.stale) {
        reply.header(FRONTEND_STALE_RESPONSE_HEADER, 'true');
      }
    }
    return payload;
  });

  server.setErrorHandler((error: FastifyError, _request, reply) => {
    const statusCode = error.statusCode && error.statusCode >= 400 ? error.statusCode : 400;
    // 12-09: a refused settings value says what and where, never as raw JSON (see validationIssues.ts).
    const issues = statusCode === 400 ? flattenValidationIssues(error) : undefined;
    reply.code(statusCode).send({ error: issues ? validationIssuesSummary(issues) : error.message,
      ...(issues ? { issues } : {}), ...('code' in error && error.code ? { code: error.code } : {}) });
  });

  server.get('/health', async () => ({ ok: true, service: 'operator-console' }));
  deps.auth.registerRoutes(server);
  server.get('/api/v1/health', async () => ({ ok: true, service: 'operator-console' }));
  server.get('/api/settings', async () => deps.accountRuntimes.launcherState());
  server.get('/api/v1/operator-console/session', async (request) =>
    requireAuthenticatedPrincipal(authenticatedPrincipals, request));
  server.get('/api/v1/operator-console/account-profile', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const principal = requireAuthenticatedPrincipal(authenticatedPrincipals, request);
    return deps.appearance?.accountProfile(principal, request) ?? { displayName: principal.displayName };
  });
  const appearanceQuery = z.object({}).strict();
  server.get(APPEARANCE_PATH, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (!appearanceQuery.safeParse(request.query).success) return reply.code(400).send({ error: 'Invalid appearance request.' });
    if (!deps.appearance) return reply.code(503).send({ error: 'Appearance synchronization is unavailable.' });
    return deps.appearance.get(requireAuthenticatedPrincipal(authenticatedPrincipals, request), request);
  });
  server.patch(`${APPEARANCE_PATH}/:profile`, { bodyLimit: APPEARANCE_BODY_LIMIT }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') {
      return reply.code(415).send({ error: 'Expected application/json.' });
    }
    const profile = profileSchema.safeParse((request.params as { profile: unknown }).profile);
    if (!profile.success || !appearanceQuery.safeParse(request.query).success) {
      return reply.code(400).send({ error: 'Invalid appearance profile.' });
    }
    const fields = parseAppearancePatch(profile.data, request.body);
    if (!fields.success) return reply.code(400).send({ error: 'Invalid appearance settings.' });
    if (!deps.appearance) return reply.code(503).send({ error: 'Appearance synchronization is unavailable.' });
    return deps.appearance.patch(requireAuthenticatedPrincipal(authenticatedPrincipals, request), request, profile.data, fields.data);
  });
  server.get(WORKSPACE_ORDER_PATH, async (request, reply) => {
    if (!deps.workspaceOrder) return reply.code(503).send({ error: 'The workspace order is unavailable.' });
    return deps.workspaceOrder.get(requireAuthenticatedPrincipal(authenticatedPrincipals, request));
  });
  server.put(WORKSPACE_ORDER_PATH, { bodyLimit: WORKSPACE_ORDER_BODY_LIMIT }, async (request, reply) => {
    const body = workspaceOrderBodySchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: 'Invalid workspace order.' });
    if (!deps.workspaceOrder) return reply.code(503).send({ error: 'The workspace order is unavailable.' });
    return deps.workspaceOrder.save(requireAuthenticatedPrincipal(authenticatedPrincipals, request), body.data.order);
  });
  server.get('/api/v1/operator-console/manifest', async (request) =>
    deps.registry.manifest(deps.config, await pluginPages.moduleManifests(), frontendStatusForRequest(frontendBuild, request)));
  server.get('/api/v1/operator-console/catalog', async () => catalog.catalog());
  server.get('/api/v1/operator-console/workflow-actions', async (request) => deps.operations.workflowActionMetadata(request.query));
  server.get('/api/v1/operator-console/catalog/search', async (request) => {
    const query = request.query as { q?: string | undefined };
    return catalog.search(query.q ?? '');
  });
  server.get('/api/v1/operator-console/controls', async (request) => {
    const query = operatorConsoleControlQuerySchema.parse(request.query ?? {});
    const result = await controlReads.read(query);
    return { ...result, ...(query.runtimeBindingId && result.controls.some(control => control.descriptor.ui.textDefinitions?.length || control.descriptor.ui.widget === 'localized-text')
      ? { locale: await catalog.scopeLocale(query) } : {}) };
  });
  server.get('/api/v1/operator-console/plugin-requirements', async (request) => {
    const query = operatorConsoleControlQuerySchema.parse(request.query ?? {});
    return catalog.pluginRequirementStates ? catalog.pluginRequirementStates(query) : { plugins: [] };
  });
  server.get('/api/v1/operator-console/controls/:id', async (request) => {
    const { id } = operatorConsoleControlParamsSchema.parse(request.params);
    const query = operatorConsoleControlQuerySchema.parse(request.query ?? {});
    return catalog.controlValue(id, query);
  });
  server.get('/api/v1/operator-console/controls/:id/text-translation', async (request) => {
    const { id } = operatorConsoleControlParamsSchema.parse(request.params);
    return catalog.textTranslationStatus(id, operatorConsoleControlQuerySchema.parse(request.query ?? {}));
  });
  server.post('/api/v1/operator-console/controls/:id/text-translation/flush', async (request) => {
    const { id } = operatorConsoleControlParamsSchema.parse(request.params);
    const { retryNow, ...context } = operatorConsoleTextTranslationFlushSchema.parse(request.body ?? {});
    return catalog.flushTextTranslation(id, context, { retryNow });
  });
  server.patch('/api/v1/operator-console/controls/:id', async (request) => {
    const { id } = operatorConsoleControlParamsSchema.parse(request.params);
    const mutation = await catalog.patchControlWithResult(id, request.body ?? {});
    controlReads.invalidate();
    const descriptor = mutation.control.descriptor;
    if (mutation.changed && descriptor.auditAction) {
      await deps.operations.auditOperatorConsoleControlChange({
        auditAction: descriptor.auditAction,
        controlId: descriptor.id,
        plane: descriptor.plane,
        storageKind: descriptor.storage.kind,
        clear: mutation.auditContext.clear,
        sensitive: descriptor.sensitivity.sensitive,
        ...(mutation.auditContext.runtimeBindingId
          ? { runtimeBindingId: mutation.auditContext.runtimeBindingId }
          : {}),
        ...(mutation.auditContext.profileId ? { profileId: mutation.auditContext.profileId } : {}),
        ...(mutation.auditContext.unitId ? { unitId: mutation.auditContext.unitId } : {})
      });
    }
    return mutation.control;
  });

  server.post('/api/v1/operator-console/actions/:actionId', async (request, reply) => {
    const { actionId } = operatorConsoleActionParamsSchema.parse(request.params);
    const action = catalog.getActionDescriptor(actionId);
    if (actionId === TRAFFIC_PRESET_ACTION) {
      const result = await catalog.applyTrafficPreset(request.body ?? {});
      controlReads.invalidate();
      await deps.operations.auditOperatorConsoleControlChange({ auditAction: 'operator_console.traffic.preset', controlId: actionId, plane: 'db-runtime-setting', storageKind: 'runtime-setting', runtimeBindingId: (request.body as { runtimeBindingId: string }).runtimeBindingId, clear: false, sensitive: false });
      return result;
    }
    if (action?.plane === 'docker-lifecycle-action') {
      catalog.executeDockerLifecycleAction(actionId, request.body ?? {});
      if (actionId === 'compose.bot.start' || actionId === 'compose.bot.stop' || actionId === 'compose.bot.restart') {
        const envFile = await selectedLifecycleEnvFile(deps.accountRuntimes, request.body);
        if (actionId === 'compose.bot.start') {
          await deps.accountRuntimes.startBot(envFile);
        } else if (actionId === 'compose.bot.stop') {
          await deps.accountRuntimes.stopBot(envFile);
        } else {
          await deps.accountRuntimes.restartBot(envFile);
        }
        return deps.accountRuntimes.runtimeState(envFile);
      }
      return catalog.executeDockerLifecycleAction(actionId, request.body ?? {});
    }
    if (actionId === 'crew.inbox') {
      const principal = requireAuthenticatedPrincipal(authenticatedPrincipals, request);
      if (!principal.permissions.full && (request.body as { managementUnit?: unknown })?.managementUnit !== undefined)
        return reply.code(403).send();
      return deps.operations.executeOperatorConsoleAction(actionId, request.body ?? {}, principal.permissions.full ? principal.operatorId : undefined);
    }
    return deps.operations.executeOperatorConsoleAction(actionId, request.body ?? {});
  });

  const viewerOwner = (req: FastifyRequest) => requireAuthenticatedPrincipal(authenticatedPrincipals, req).operatorId;
  const requireViewer = (req: FastifyRequest, data: unknown) =>
    whatsappWeb.requireViewer(data, viewerOwner(req), deps.auth.viewerSessionKey(req), req.headers['x-wabp-viewer']);
  server.get('/api/v1/whatsapp-web/stream', (req, reply) => {
    const owner = viewerOwner(req);
    return whatsappWeb.stream(req, reply, owner, deps.auth.viewerSessionKey(req), async () => {
      const principal = await deps.auth.authenticateRequest(req);
      return principal.permissions.full && principal.operatorId === owner;
    });
  });
  server.get(CHAT_EVENT_STREAM_PATH, { exposeHeadRoute: false }, (req, reply) => {
    const principal = requireAuthenticatedPrincipal(authenticatedPrincipals, req);
    if (!chatEventStream) return reply.code(503).send({ error: 'Chat event stream is unavailable.' });
    let opening = true;
    return chatEventStream.open(req, reply, principal.operatorId, async crewId => {
      const current = opening ? principal : await deps.auth.authenticateRequest(req);
      opening = false;
      if (current.operatorId !== principal.operatorId || !principalAllowsApi(current, req.method, CHAT_EVENT_STREAM_PATH)) return null;
      if (crewId === undefined) {
        if (!current.permissions.full) return null;
        const preferences = await deps.operations.operatorChatNotificationPreferences(JSON.stringify([current.provider, current.operatorId]));
        return preferences.enabled ? deps.operations.operatorChatNotificationBindings() : null;
      }
      return deps.operations.crewInboxEventBindings(crewId);
    });
  });
  server.post('/api/v1/whatsapp-web/control', req => { requireViewer(req, req.body); return whatsappWeb.setControl(req.body); });
  // An operator moves the account's window between the primary device's display and WhatsApp Web.
  server.post('/api/v1/whatsapp-web/display', req => { requireViewer(req, req.body); return whatsappWeb.switchDisplay(req.body); });
  server.post('/api/v1/whatsapp-web/input', req => { requireViewer(req, req.body); return whatsappWeb.dispatchInput(req.body); });
  server.post('/api/v1/whatsapp-web/files', { bodyLimit: WHATSAPP_WEB_FILE_LIMIT }, req => {
    requireViewer(req, req.query); return whatsappWeb.uploadFile(req.query, req.body);
  });
  server.post('/api/v1/whatsapp-web/files/complete', req => { requireViewer(req, req.body); return whatsappWeb.finishFiles(req.body); });
  server.get('/api/v1/whatsapp-web/files/android', req => whatsappWeb.refreshPrimaryFiles(requireViewer(req, req.query)));
  server.get('/api/v1/whatsapp-web/files/download', (req, reply) => { requireViewer(req, req.query); return whatsappWeb.downloadFile(req.query, reply); });
  server.post('/api/v1/whatsapp-web/integration', { bodyLimit: 192 * 1024 }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const result = await whatsappWeb.integration(requireViewer(req, req.body), req.body);
    if (Buffer.isBuffer(result)) return reply.type('image/png').send(result);
    return result;
  });
  const mediaRoute = '/api/v1/whatsapp-web/media/sessions';
  const peerId = (req: FastifyRequest) => z.object({ id: z.string().uuid() }).parse(req.params).id;
  server.post(mediaRoute, (req, reply) => {
    requireViewer(req, req.body); reply.header('cache-control', 'no-store'); return whatsappWeb.media.create(req.body);
  });
  server.post(mediaRoute + '/:id/restart', (req, reply) => {
    reply.header('cache-control', 'no-store'); return whatsappWeb.media.restart(peerId(req), requireViewer(req, req.body));
  });
  server.post(mediaRoute + '/:id/answer', (req, reply) => {
    reply.header('cache-control', 'no-store'); return whatsappWeb.media.answer(peerId(req), requireViewer(req, req.body), req.body);
  });
  server.patch(mediaRoute + '/:id', req => whatsappWeb.media.renew(peerId(req), requireViewer(req, req.body),
    z.object({ decoded: z.boolean().default(false) }).parse(req.body).decoded));
  server.delete(mediaRoute + '/:id', req => whatsappWeb.media.close(peerId(req), requireViewer(req, req.body)));

  deps.registry.registerRoutes(server, {
    config: deps.config,
    accountRuntimes: deps.accountRuntimes,
    operations: deps.operations,
    whatsappLinks,
    whatsappWeb,
    notifications,
    primaryDeviceOnboarding: deps.primaryDeviceOnboarding ?? null,
    primaryDevice: deps.primaryDevice ?? null,
    dovecote: deps.dovecote ?? null
  });

  server.get('/', (_request, reply) => sendStatic(reply, staticRoot, 'index.html', { spaFallback: false }));
  server.get('/*', (request, reply) => {
    if (request.url.startsWith('/api/')) return reply.code(404).send({ error: 'Not found.' });
    const params = request.params as { '*': string | undefined };
    const asset = params['*'] || 'index.html';
    return sendStatic(reply, staticRoot, asset, { spaFallback: !asset.startsWith('assets/') });
  });

  return server;
}

function createControlReadCoordinator(catalog: ControlCatalogService) {
  const inFlight = new Map<string, Promise<{ controls: OperatorConsoleControlValue[]; integrations?: PluginIntegrationSection[]; textVariableSets?: PluginTextVariableSetOffer[] }>>();
  const successful = new Map<string, {
    expiresAt: number;
    value: { controls: OperatorConsoleControlValue[]; integrations?: PluginIntegrationSection[]; textVariableSets?: PluginTextVariableSetOffer[] };
  }>();
  let running = 0;
  const waiting: Array<() => void> = [];
  const schedule = <T>(run: () => Promise<T>): Promise<T> => new Promise((resolve, reject) => {
    const start = () => {
      running += 1;
      void run().then(resolve, reject).finally(() => {
        running -= 1;
        waiting.shift()?.();
      });
    };
    if (running < CONTROL_READ_CONCURRENCY) start();
    else waiting.push(start);
  });
  let generation = 0;

  const read = (query: OperatorConsoleControlQuery): Promise<{ controls: OperatorConsoleControlValue[]; integrations?: PluginIntegrationSection[]; textVariableSets?: PluginTextVariableSetOffer[] }> => {
    const key = JSON.stringify([query.runtimeBindingId ?? null, query.profileId ?? null, query.pluginId ?? null]);
    const now = Date.now();
    for (const [cachedKey, cached] of successful) {
      if (cached.expiresAt <= now) successful.delete(cachedKey);
    }
    const cached = successful.get(key);
    if (cached) {
      return Promise.resolve(cached.value);
    }
    const existing = inFlight.get(key);
    if (existing) {
      return existing;
    }

    const scheduledGeneration = generation;
    const scheduled = schedule(async () => {
      const allDescriptors = await catalog.listControls();
      const integrations = query.pluginId && catalog.integrationSections
        ? await catalog.integrationSections(query.pluginId, query, allDescriptors)
        : [];
      const integrationControlIds = new Set(integrations.flatMap(section => section.controlIds));
      const descriptors = allDescriptors
        .filter((control) => query.runtimeBindingId || !controlRequiresRuntime(control))
        .filter((control) => integrationControlIds.has(control.id) || !query.pluginId || (
          control.storage.kind === 'message-catalog' ? (control.storage.pluginId ?? control.storage.namespace) === query.pluginId : control.plane === 'plugin-profile-config' && (
            control.storage.kind === 'plugin-profile-config'
              ? control.storage.pluginId === query.pluginId
              : control.id.startsWith(`plugin.${query.pluginId}.`)
          )
        ));
      const readControl = catalog.createReadSession(query);
      const controls: OperatorConsoleControlValue[] = [];
      for (let offset = 0; offset < descriptors.length; offset += CONTROL_READ_BATCH_SIZE) {
        controls.push(...await Promise.all(
          descriptors.slice(offset, offset + CONTROL_READ_BATCH_SIZE)
            .map(readControl)
        ));
      }
      const textVariableSets = query.pluginId && catalog.textVariableSets
        ? await catalog.textVariableSets(query.pluginId, query)
        : [];
      const value = { controls, ...(integrations.length ? { integrations } : {}), ...(textVariableSets.length ? { textVariableSets } : {}) };
      if (scheduledGeneration === generation) {
        if (successful.size >= CONTROL_READ_CACHE_MAX_ENTRIES) {
          const oldestKey = successful.keys().next().value as string | undefined;
          if (oldestKey !== undefined) successful.delete(oldestKey);
        }
        successful.set(key, {
          expiresAt: Date.now() + CONTROL_READ_SUCCESS_TTL_MS,
          value
        });
      }
      return value;
    });
    inFlight.set(key, scheduled);
    const clear = () => {
      if (inFlight.get(key) === scheduled) {
        inFlight.delete(key);
      }
    };
    scheduled.then(clear, clear);
    return scheduled;
  };

  return {
    read,
    invalidate(): void {
      generation += 1;
      successful.clear();
    }
  };
}

interface OperatorConsoleFrontendBuildMetadata {
  buildId: string | null;
}

function readFrontendBuildMetadata(root: string): OperatorConsoleFrontendBuildMetadata {
  const filePath = path.join(root, FRONTEND_BUILD_METADATA_FILE);
  if (!existsSync(filePath)) {
    return { buildId: null };
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { buildId?: unknown };
    const buildId = typeof parsed.buildId === 'string' ? parsed.buildId.trim() : '';
    return { buildId: buildId || null };
  } catch {
    return { buildId: null };
  }
}

function frontendStatusForRequest(metadata: OperatorConsoleFrontendBuildMetadata, request: FastifyRequest): OperatorConsoleFrontendStatus {
  const requestedBuildId = requestHeaderValue(request, FRONTEND_BUILD_REQUEST_HEADER);
  return {
    buildId: metadata.buildId,
    stale: Boolean(metadata.buildId && requestedBuildId && requestedBuildId !== metadata.buildId)
  };
}

function requestHeaderValue(request: FastifyRequest, name: string): string {
  const value = request.headers[name];
  if (Array.isArray(value)) {
    return value[0]?.trim() ?? '';
  }
  return typeof value === 'string' ? value.trim() : '';
}

function controlRequiresRuntime(control: ControlDescriptor): boolean {
  return control.storage.kind === 'message-catalog' || control.storage.kind === 'runtime-binding-config' ||
    (control.storage.kind === 'runtime-setting' && !isPlatformTransportSetting(control.storage.key)) ||
    control.storage.kind === 'plugin-profile-config';
}

async function selectedLifecycleEnvFile(accountRuntimes: OperatorConsoleAccountRuntimeService, body: unknown): Promise<string> {
  const requested = operatorConsoleActionBodySchema.parse(body ?? {}).envFile;
  if (requested) {
    return requested;
  }
  const state = await accountRuntimes.launcherState();
  const envFile = state.selectedEnvFile || state.selectedRuntime?.envFile || state.runtimes[0]?.envFile;
  if (!envFile) {
    throw Object.assign(new Error('No bot runtime config is available.'), { statusCode: 404 });
  }
  return envFile;
}

function sendStatic(reply: FastifyReply, root: string, asset: string, options: { spaFallback: boolean }): FastifyReply {
  const filePath = resolveStaticAsset(root, asset, options.spaFallback);
  if (!filePath) {
    return reply.code(404).send('Not found');
  }
  const body = readFileSync(filePath);
  reply.header('Cache-Control', 'no-store');
  reply.header('Content-Length', body.length);
  reply.type(contentType(filePath));
  return reply.send(body);
}

function resolveStaticAsset(root: string, asset: string, spaFallback: boolean): string | null {
  const normalizedRoot = path.resolve(root);
  const requested = path.resolve(normalizedRoot, asset);
  const insideRoot = requested === normalizedRoot || requested.startsWith(`${normalizedRoot}${path.sep}`);
  if (!insideRoot) {
    return null;
  }
  if (existsSync(requested) && statSync(requested).isFile()) {
    return requested;
  }
  const indexPath = path.join(normalizedRoot, 'index.html');
  if (spaFallback && existsSync(indexPath)) {
    return indexPath;
  }
  return null;
}

function contentType(asset: string): string {
  if (asset.endsWith('.html')) {
    return 'text/html; charset=utf-8';
  }
  if (asset.endsWith('.css')) {
    return 'text/css; charset=utf-8';
  }
  if (asset.endsWith('.js')) {
    return 'text/javascript; charset=utf-8';
  }
  if (asset.endsWith('.svg')) {
    return 'image/svg+xml';
  }
  if (asset.endsWith('.png')) {
    return 'image/png';
  }
  if (asset.endsWith('.ico')) {
    return 'image/x-icon';
  }
  if (asset.endsWith('.webp')) {
    return 'image/webp';
  }
  if (asset.endsWith('.map')) {
    return 'application/json; charset=utf-8';
  }
  if (asset.endsWith('.json')) {
    return 'application/json; charset=utf-8';
  }
  return 'application/octet-stream';
}

function assertTrustedOrigin(
  request: FastifyRequest,
  expectedOrigin: string,
  options: { allowCrossSiteNavigation?: boolean | undefined } = {}
): void {
  const origin = request.headers.origin;
  if (origin !== undefined && origin !== expectedOrigin) {
    throw Object.assign(new Error('Request origin validation failed.'), { statusCode: 403 });
  }
  if (isMutationRequest(request) && origin !== expectedOrigin) {
    throw Object.assign(new Error('Request origin validation failed.'), { statusCode: 403 });
  }
  const fetchSite = request.headers['sec-fetch-site'];
  const callbackNavigation = options.allowCrossSiteNavigation &&
    request.method === 'GET' &&
    (fetchSite === 'same-site' || fetchSite === 'cross-site') &&
    request.headers['sec-fetch-mode'] === 'navigate' &&
    request.headers['sec-fetch-dest'] === 'document';
  if (
    fetchSite !== undefined &&
    fetchSite !== 'same-origin' &&
    fetchSite !== 'none' &&
    !callbackNavigation
  ) {
    throw Object.assign(new Error('Cross-site requests are not allowed.'), { statusCode: 403 });
  }
}

function principalAllowsApi(principal: OperatorConsolePrincipal, method: string, pathname: string): boolean {
  if (principal.authorizationKind !== 'machine-e2e' || principal.permissions.full) return true;
  // EventSource performs a GET under the same read authorization as the inbox action.
  return pathname === CHAT_EVENT_STREAM_PATH
    ? machineReadApiAllowed('POST', '/api/v1/operator-console/actions/crew.inbox')
    : machineReadApiAllowed(method, pathname);
}

function isMutationRequest(request: FastifyRequest): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(request.method.toUpperCase());
}

function requireAuthenticatedPrincipal(
  principals: WeakMap<FastifyRequest, OperatorConsolePrincipal>,
  request: FastifyRequest
): OperatorConsolePrincipal {
  const principal = principals.get(request);
  if (!principal) {
    throw Object.assign(new Error('Authentication required.'), { statusCode: 401 });
  }
  return principal;
}

