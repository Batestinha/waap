import type { TopomareBrowserRegistrationService } from '../../platform/integrations/topomareBrowserRegistration/service';
import { registerTopomareBrowserRegistrationRoutes } from '../../platform/integrations/topomareBrowserRegistration/routes';
import { registerChatArchiveWebRoute } from '../../platform/chatArchive/chatArchiveWebHttp';
import cors from '@fastify/cors';
import fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest
} from 'fastify';
import { PIWIGO_ALBUM_UPLOAD_OBSERVED_ACTION } from '@topomare/contracts';
import { z } from 'zod';
import type { AppConfig } from '../../platform/config/runtimeConfig';
import {
  PIWIGO_GALLERY_CALLBACK_BODY_LIMIT_BYTES,
  PIWIGO_GALLERY_CALLBACK_PATH,
  PiwigoGalleryCallbackHttpError,
  type PiwigoGalleryCallbackService
} from '../../platform/integrations/piwigoGalleryCallback/service';
import {
  PiwigoGalleryCallbackAuthenticationError,
  type PiwigoGalleryCallbackPrincipal
} from '../../platform/integrations/piwigoGalleryCallback/tokenVerifier';
import { TOPOMARE_REGISTRATION_LINK_PATH } from '../../platform/integrations/topomareRegistrationLink/config';
import {
  TOPOMARE_PROVIDER_SIGN_IN_NOTICE_BODY_LIMIT_BYTES,
  TOPOMARE_PROVIDER_SIGN_IN_NOTICE_PATH,
  TopomareProviderSignInNoticeHttpError,
  type TopomareProviderSignInNoticeService
} from '../../platform/integrations/topomareProviderSignInNotice/service';
import {
  TOPOMARE_REGISTRATION_LINK_BODY_LIMIT_BYTES,
  TopomareRegistrationLinkHttpError,
  type TopomareRegistrationLinkService
} from '../../platform/integrations/topomareRegistrationLink/service';
import {
  TOPOMARE_MFA_WHATSAPP_BODY_LIMIT_BYTES,
  TOPOMARE_MFA_WHATSAPP_PATH,
  TOPOMARE_MFA_WHATSAPP_PURPOSE,
  TOPOMARE_PASSWORD_RECOVERY_WHATSAPP_PATH,
  TOPOMARE_PASSWORD_RECOVERY_WHATSAPP_PURPOSE,
  TopomareMfaWhatsappAuthenticationError,
  TopomareMfaWhatsappHttpError,
  type TopomareMfaWhatsappPurpose,
  type TopomareMfaWhatsappService
} from '../../platform/integrations/topomareMfaWhatsapp/service';
import {
  TOPOMARE_MFA_RUNTIME_READINESS_HOST,
  TOPOMARE_MFA_RUNTIME_READINESS_PATH
} from '../../platform/integrations/topomareMfaWhatsapp/releaseReceipt';
import type { TransportProviderRuntimeId, TransportStatusSnapshot } from '../../platform/transport/transportTypes';
import {
  BUILTIN_TRANSPORT_PROVIDERS,
  orderedRuntimeTransportProviders,
  transportProviderLabel,
  transportProviderMetadataOrDefault,
  type TransportProviderMetadata
} from '../../platform/transport/providerRegistry';
import { transportFeatureMethodNames } from '../../platform/transport/capabilities';
import type { PluginRuntimeActivationSnapshot } from '../../platform/pluginRuntime/runtime/pluginRuntimeActivationSession';

const runtimeActionParamsSchema = z.object({
  actionId: z.string().min(1)
});

export interface RuntimeAdminActionRegistry {
  execute(
    actionId: string,
    body: unknown,
    onProgress?: ((progress: RuntimeAdminActionProgress) => void) | undefined
  ): Promise<unknown>;
}

export interface RuntimeAdminActionProgress {
  phase: string;
  [key: string]: unknown;
}

export type RuntimeKind = 'hybrid';
export type RuntimeReadinessState = 'starting' | 'ready' | 'disconnected' | 'failed';

export interface RuntimeStatus {
  runtime: RuntimeKind;
  transport: TransportStatusSnapshot;
  whatsAppSessionId: string;
  runtimeBindingId: string;
  whatsAppAccountId: string;
  whatsappEnabled: boolean;
  whatsappReady: boolean;
  state: RuntimeReadinessState;
  pluginRuntime?: PluginRuntimeActivationSnapshot | undefined;
  botWid?: string | undefined;
  pairingCode?: RuntimePairingCodeStatus | undefined;
  qrCode?: RuntimeQrCodeStatus | undefined;
  lastReadyAt?: string | undefined;
  lastDisconnectedAt?: string | undefined;
  lastError?: string | undefined;
  /** App state collections whose repair was requested from the primary phone (whatsmeow). */
  appStateRecovery?: RuntimeAppStateRecovery[] | undefined;
}

/** A WhatsApp app state collection the transport asked the primary phone to repair. */
export interface RuntimeAppStateRecovery {
  collection: string;
  requestedAt: string;
  completedAt: string | null;
  error: string | null;
  /** True while the phone has not answered the latest request. */
  pending: boolean;
}

export interface RuntimePairingCodeStatus {
  code: string;
  providerId?: TransportProviderRuntimeId | undefined;
  receivedAt: string;
  expiresAt?: string | undefined;
}

export interface RuntimeQrCodeStatus {
  value: string;
  providerId?: TransportProviderRuntimeId | undefined;
  receivedAt: string;
  matrix: string[];
}

export function createServer(input: {
  config: AppConfig;
  runtimeActions?: RuntimeAdminActionRegistry | undefined;
  runtimeStatus?: (() => RuntimeStatus | Promise<RuntimeStatus>) | undefined;
  piwigoGalleryCallback?: PiwigoGalleryCallbackService | undefined;
  topomareRegistrationLink?: TopomareRegistrationLinkService | undefined;
  topomareProviderSignInNotice?: TopomareProviderSignInNoticeService | undefined;
  topomareBrowserRegistration?: TopomareBrowserRegistrationService | undefined;
  chatArchiveWeb?: Parameters<typeof registerChatArchiveWebRoute>[1] | undefined;
  topomareMfaWhatsapp?: TopomareMfaWhatsappService | undefined;
  topomareMfaWhatsappTransportReady?: (() => Promise<boolean>) | undefined;
}) {
  const server = fastify({ logger: false });
  void server.register(cors);

  server.get('/health', async () => ({
    ok: true,
    runtime: runtimeKind(input.config)
  }));

  server.get('/ready', async (_request, reply) => {
    const status = await runtimeStatusFor(input.config, input.runtimeStatus);
    const primary = status.transport.components.find((component) => component.role === 'primary');
    const ok = status.whatsappReady && (primary?.ready ?? true);
    const { pairingCode: _pairingCode, qrCode: _qrCode, ...publicStatus } = status;
    return reply.code(ok ? 200 : 503).send({
      ok,
      ...publicStatus
    });
  });

  server.get('/internal/runtime/status', async (request) => {
    assertInternalAdminRequest(request, input.config);
    return {
      ok: true,
      ...(await runtimeStatusFor(input.config, input.runtimeStatus))
    };
  });

  server.post('/internal/admin/actions/:actionId', async (request, reply) => {
    assertInternalAdminRequest(request, input.config);
    if (!input.runtimeActions) {
      return reply.code(503).send({ error: 'Runtime admin actions are not registered.' });
    }
    const { actionId } = runtimeActionParamsSchema.parse(request.params);
    if (actionId === PIWIGO_ALBUM_UPLOAD_OBSERVED_ACTION) {
      return reply.code(404).send({ error: 'Unknown runtime admin action.' });
    }
    if (request.headers.accept?.split(',').some((value) => value.trim().startsWith('application/x-ndjson'))) {
      reply.hijack();
      reply.raw.writeHead(200, {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff'
      });
      const startedAt = Date.now();
      const write = (event: Record<string, unknown>) => {
        if (!reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.write(`${JSON.stringify(event)}\n`);
        }
      };
      write({ type: 'accepted', actionId });
      const heartbeat = setInterval(() => {
        write({ type: 'heartbeat', actionId, elapsedMs: Date.now() - startedAt });
      }, 10_000);
      heartbeat.unref();
      try {
        const result = await input.runtimeActions.execute(actionId, request.body ?? {}, (progress) => {
          write({ ...progress, type: 'progress', actionId });
        });
        write({ type: 'complete', actionId, result });
      } catch (error) {
        write({
          type: 'error',
          actionId,
          error: error instanceof Error ? error.message : String(error)
        });
      } finally {
        clearInterval(heartbeat);
        if (!reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.end();
        }
      }
      return reply;
    }
    return {
      ok: true,
      actionId,
      result: await input.runtimeActions.execute(actionId, request.body ?? {})
    };
  });

  if (input.piwigoGalleryCallback) {
    registerPiwigoGalleryCallbackRoute(server, input.piwigoGalleryCallback);
  }
  if (input.topomareRegistrationLink) {
    registerTopomareRegistrationLinkRoute(server, input.topomareRegistrationLink);
  }
  if (input.topomareProviderSignInNotice) {
    registerTopomareProviderSignInNoticeRoute(server, input.topomareProviderSignInNotice);
  }
  if (input.topomareMfaWhatsapp) {
    registerTopomareMfaWhatsappRoute(
      server,
      input.topomareMfaWhatsapp,
      input.topomareMfaWhatsappTransportReady
    );
  }

  if (input.topomareBrowserRegistration) registerTopomareBrowserRegistrationRoutes(server, input.topomareBrowserRegistration);
  if (input.chatArchiveWeb) registerChatArchiveWebRoute(server, input.chatArchiveWeb);
  return server;
}

function registerTopomareRegistrationLinkRoute(
  server: FastifyInstance,
  service: TopomareRegistrationLinkService
): void {
  void server.register(async (registrationRoutes: FastifyInstance) => {
    const principals = new WeakMap<FastifyRequest, PiwigoGalleryCallbackPrincipal>();
    registrationRoutes.addHook('onSend', async (_request, reply, payload) => {
      void reply.header('cache-control', 'no-store');
      void reply.header('pragma', 'no-cache');
      void reply.header('x-content-type-options', 'nosniff');
      return payload;
    });
    registrationRoutes.setErrorHandler((error: FastifyError, _request, reply) => {
      if (error instanceof PiwigoGalleryCallbackAuthenticationError) {
        return reply.code(401).send({ error: 'unauthorized' });
      }
      if (error instanceof TopomareRegistrationLinkHttpError) {
        return reply.code(error.statusCode).send({ error: error.publicCode });
      }
      const fastifyError = error as { code?: string | undefined; statusCode?: number | undefined };
      if (fastifyError.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || fastifyError.statusCode === 413) {
        return reply.code(413).send({ error: 'payload_too_large' });
      }
      if (error instanceof z.ZodError || fastifyError.statusCode === 400) {
        return reply.code(400).send({ error: 'invalid_request' });
      }
      return reply.code(503).send({ error: 'service_unavailable' });
    });
    registrationRoutes.post('/v1/internal/topomare-registration/resolve-whatsapp', {
      bodyLimit: TOPOMARE_REGISTRATION_LINK_BODY_LIMIT_BYTES,
      onRequest: async (request) => {
        principals.set(request, await service.authenticate(exactRawHeader(request, 'authorization')));
      }
    }, async (request) => {
      const principal = principals.get(request);
      if (!principal) throw new PiwigoGalleryCallbackAuthenticationError();
      return service.resolveWhatsapp(request.body, principal);
    });
    registrationRoutes.post(TOPOMARE_REGISTRATION_LINK_PATH, {
      bodyLimit: TOPOMARE_REGISTRATION_LINK_BODY_LIMIT_BYTES,
      onRequest: async (request) => {
        const principal = await service.authenticate(exactRawHeader(request, 'authorization'));
        const contentType = exactRawHeader(request, 'content-type');
        if (
          typeof contentType !== 'string'
          || !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(contentType)
        ) {
          throw new TopomareRegistrationLinkHttpError(415, 'unsupported_media_type');
        }
        if (exactRawHeader(request, 'idempotency-key') === undefined) {
          throw new TopomareRegistrationLinkHttpError(400, 'invalid_request');
        }
        principals.set(request, principal);
      }
    }, async (request, reply) => {
      const principal = principals.get(request);
      if (!principal) throw new PiwigoGalleryCallbackAuthenticationError();
      await service.process(
        request.body,
        exactRawHeader(request, 'idempotency-key'),
        principal
      );
      return reply.code(204).send();
    });
  });
}

function registerTopomareProviderSignInNoticeRoute(
  server: FastifyInstance,
  service: TopomareProviderSignInNoticeService
): void {
  void server.register(async (noticeRoutes: FastifyInstance) => {
    const principals = new WeakMap<FastifyRequest, PiwigoGalleryCallbackPrincipal>();
    noticeRoutes.addHook('onSend', async (_request, reply, payload) => {
      void reply.header('cache-control', 'no-store');
      void reply.header('pragma', 'no-cache');
      void reply.header('x-content-type-options', 'nosniff');
      return payload;
    });
    noticeRoutes.setErrorHandler((error: FastifyError, _request, reply) => {
      if (error instanceof PiwigoGalleryCallbackAuthenticationError) {
        return reply.code(401).send({ outcome: 'unauthorized' });
      }
      if (error instanceof TopomareProviderSignInNoticeHttpError) {
        return reply.code(error.statusCode).send({ outcome: error.outcome });
      }
      const fastifyError = error as { code?: string | undefined; statusCode?: number | undefined };
      if (fastifyError.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || fastifyError.statusCode === 413) {
        return reply.code(413).send({ outcome: 'invalid' });
      }
      if (error instanceof z.ZodError || fastifyError.statusCode === 400 || fastifyError.statusCode === 415) {
        return reply.code(400).send({ outcome: 'invalid' });
      }
      return reply.code(503).send({ outcome: 'failed' });
    });
    noticeRoutes.post(TOPOMARE_PROVIDER_SIGN_IN_NOTICE_PATH, {
      bodyLimit: TOPOMARE_PROVIDER_SIGN_IN_NOTICE_BODY_LIMIT_BYTES,
      onRequest: async (request) => {
        // Authenticate before the body is parsed so unauthenticated callers learn nothing.
        const principal = await service.authenticate(exactRawHeader(request, 'authorization'));
        const contentType = exactRawHeader(request, 'content-type');
        if (
          typeof contentType !== 'string'
          || !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(contentType)
          || exactRawHeader(request, 'idempotency-key') === undefined
        ) {
          throw new TopomareProviderSignInNoticeHttpError(400, 'invalid');
        }
        principals.set(request, principal);
      }
    }, async (request) => {
      const principal = principals.get(request);
      if (!principal) throw new PiwigoGalleryCallbackAuthenticationError();
      return await service.process(request.body, exactRawHeader(request, 'idempotency-key'), principal);
    });
  });
}

function registerTopomareMfaWhatsappRoute(
  server: FastifyInstance,
  service: TopomareMfaWhatsappService,
  transportReady?: (() => Promise<boolean>) | undefined
): void {
  void server.register(async (mfaRoutes: FastifyInstance) => {
    const requestDeadlines = new WeakMap<FastifyRequest, number>();
    const authenticatedRequests = new WeakSet<FastifyRequest>();
    const serviceOwnedRequests = new WeakSet<FastifyRequest>();

    mfaRoutes.addHook('onSend', async (_request, reply, payload) => {
      void reply.header('cache-control', 'no-store');
      void reply.header('pragma', 'no-cache');
      void reply.header('x-content-type-options', 'nosniff');
      return payload;
    });

    mfaRoutes.setErrorHandler(async (
      error: FastifyError,
      request: FastifyRequest,
      reply: FastifyReply
    ) => {
      if (authenticatedRequests.has(request) && !serviceOwnedRequests.has(request)) {
        await service.auditAuthenticatedHttpRejection(
          topomareMfaHttpFailureCode(error),
          requestDeadlines.get(request)
        );
      }
      if (error instanceof TopomareMfaWhatsappAuthenticationError) {
        return reply.code(401).send({ error: 'unauthorized' });
      }
      if (error instanceof TopomareMfaWhatsappHttpError) {
        if (error.retryAfterSeconds !== undefined) {
          void reply.header('retry-after', String(error.retryAfterSeconds));
        }
        return reply.code(error.statusCode).send({ error: error.publicCode });
      }
      const fastifyError = error as { code?: string | undefined; statusCode?: number | undefined };
      if (fastifyError.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || fastifyError.statusCode === 413) {
        return reply.code(413).send({ error: 'payload_too_large' });
      }
      if (fastifyError.statusCode === 400) {
        return reply.code(400).send({ error: 'invalid_request' });
      }
      return reply.code(503).send({ error: 'service_unavailable' });
    });

    const deliveryRoutes: ReadonlyArray<{
      path: string;
      purpose: TopomareMfaWhatsappPurpose;
    }> = [
      { path: TOPOMARE_MFA_WHATSAPP_PATH, purpose: TOPOMARE_MFA_WHATSAPP_PURPOSE },
      {
        path: TOPOMARE_PASSWORD_RECOVERY_WHATSAPP_PATH,
        purpose: TOPOMARE_PASSWORD_RECOVERY_WHATSAPP_PURPOSE
      }
    ];
    for (const deliveryRoute of deliveryRoutes) {
      mfaRoutes.post(deliveryRoute.path, {
        bodyLimit: TOPOMARE_MFA_WHATSAPP_BODY_LIMIT_BYTES,
        onRequest: async (request) => {
          const requestDeadlineMs = service.beginRequestDeadline();
          requestDeadlines.set(request, requestDeadlineMs);
          service.authenticate(exactRawHeader(request, 'authorization'));
          authenticatedRequests.add(request);
          service.releaseReadiness();
          if (
            !transportReady
            || !await service.transportReadyBeforeDeadline(transportReady, requestDeadlineMs)
          ) {
            throw new TopomareMfaWhatsappHttpError(503, 'service_unavailable');
          }
          const contentType = exactRawHeader(request, 'content-type');
          if (
            typeof contentType !== 'string'
            || !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(contentType)
          ) {
            throw new TopomareMfaWhatsappHttpError(415, 'unsupported_media_type');
          }
          if (exactRawHeader(request, 'idempotency-key') === undefined) {
            throw new TopomareMfaWhatsappHttpError(400, 'invalid_request');
          }
          const contentLength = request.headers['content-length'];
          if (contentLength !== undefined) {
            if (
              typeof contentLength !== 'string'
              || !/^(?:0|[1-9][0-9]*)$/u.test(contentLength)
            ) {
              throw new TopomareMfaWhatsappHttpError(400, 'invalid_request');
            }
            if (Number(contentLength) > TOPOMARE_MFA_WHATSAPP_BODY_LIMIT_BYTES) {
              throw new TopomareMfaWhatsappHttpError(413, 'payload_too_large');
            }
          }
        }
      }, async (request, reply) => {
        serviceOwnedRequests.add(request);
        const requestDeadlineMs = requestDeadlines.get(request);
        if (requestDeadlineMs === undefined) {
          throw new TopomareMfaWhatsappHttpError(503, 'service_unavailable');
        }
        await service.process(
          request.body,
          exactRawHeader(request, 'idempotency-key'),
          requestDeadlineMs,
          deliveryRoute.purpose
        );
        return reply.code(204).send();
      });
    }

    mfaRoutes.get(TOPOMARE_MFA_RUNTIME_READINESS_PATH, async (request, reply) => {
      if (request.headers.host !== TOPOMARE_MFA_RUNTIME_READINESS_HOST) {
        throw new TopomareMfaWhatsappHttpError(404, 'not_found');
      }
      if (!transportReady || !await transportReady()) {
        throw new TopomareMfaWhatsappHttpError(503, 'service_unavailable');
      }
      return reply.code(200).send(service.releaseReadiness());
    });
  });
}

function topomareMfaHttpFailureCode(error: FastifyError): string {
  if (error instanceof TopomareMfaWhatsappHttpError) {
    return error.publicCode;
  }
  const fastifyError = error as { code?: string | undefined; statusCode?: number | undefined };
  if (fastifyError.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || fastifyError.statusCode === 413) {
    return 'payload_too_large';
  }
  if (fastifyError.statusCode === 400) {
    return 'invalid_request';
  }
  return 'preflight_unavailable';
}

function exactRawHeader(request: FastifyRequest, expectedName: string): string | undefined {
  const values: string[] = [];
  const rawHeaders = request.raw.rawHeaders;
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (rawHeaders[index]?.toLowerCase() === expectedName) {
      values.push(rawHeaders[index + 1] ?? '');
    }
  }
  return values.length === 1 ? values[0] : undefined;
}

function registerPiwigoGalleryCallbackRoute(
  server: FastifyInstance,
  service: PiwigoGalleryCallbackService
): void {
  void server.register(async (callbackRoutes: FastifyInstance) => {
    const principals = new WeakMap<FastifyRequest, PiwigoGalleryCallbackPrincipal>();

    callbackRoutes.addHook('onSend', async (_request, reply, payload) => {
      void reply.header('cache-control', 'no-store');
      void reply.header('pragma', 'no-cache');
      void reply.header('x-content-type-options', 'nosniff');
      return payload;
    });

    callbackRoutes.setErrorHandler((error: FastifyError, _request: FastifyRequest, reply: FastifyReply) => {
      if (error instanceof PiwigoGalleryCallbackAuthenticationError) {
        return reply.code(401).send({ error: 'unauthorized' });
      }
      if (error instanceof PiwigoGalleryCallbackHttpError) {
        return reply.code(error.statusCode).send({ error: error.publicCode });
      }
      const fastifyError = error as { code?: string | undefined; statusCode?: number | undefined };
      if (fastifyError.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || fastifyError.statusCode === 413) {
        return reply.code(413).send({ error: 'payload_too_large' });
      }
      if (fastifyError.statusCode === 400) {
        return reply.code(400).send({ error: 'invalid_request' });
      }
      return reply.code(503).send({ error: 'service_unavailable' });
    });

    callbackRoutes.post(PIWIGO_GALLERY_CALLBACK_PATH, {
      bodyLimit: PIWIGO_GALLERY_CALLBACK_BODY_LIMIT_BYTES,
      onRequest: async (request) => {
        const principal = await service.authenticate(request.headers.authorization);
        service.rateLimit(principal);
        const contentType = request.headers['content-type'];
        if (
          typeof contentType !== 'string'
          || !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(contentType)
        ) {
          throw new PiwigoGalleryCallbackHttpError(415, 'unsupported_media_type');
        }
        const contentLength = request.headers['content-length'];
        if (contentLength !== undefined) {
          if (typeof contentLength !== 'string' || !/^(?:0|[1-9][0-9]*)$/u.test(contentLength)) {
            throw new PiwigoGalleryCallbackHttpError(400, 'invalid_request');
          }
          if (Number(contentLength) > PIWIGO_GALLERY_CALLBACK_BODY_LIMIT_BYTES) {
            throw new PiwigoGalleryCallbackHttpError(413, 'payload_too_large');
          }
        }
        principals.set(request, principal);
      }
    }, async (request) => {
      const principal = principals.get(request);
      if (!principal) throw new PiwigoGalleryCallbackAuthenticationError();
      return await service.process(request.body, principal);
    });
  });
}

export function defaultRuntimeStatus(config: AppConfig): RuntimeStatus {
  return {
    runtime: runtimeKind(config),
    transport: defaultTransportStatus(config),
    whatsAppSessionId: config.WHATSAPP_SESSION_ID,
    runtimeBindingId: config.RUNTIME_BINDING_ID,
    whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
    whatsappEnabled: true,
    whatsappReady: false,
    state: 'starting'
  };
}

async function runtimeStatusFor(
  config: AppConfig,
  provider?: (() => RuntimeStatus | Promise<RuntimeStatus>) | undefined
): Promise<RuntimeStatus> {
  return await (provider?.() ?? defaultRuntimeStatus(config));
}

export function runtimeKind(_config: AppConfig): RuntimeKind {
  return 'hybrid';
}

export function defaultTransportStatus(config: AppConfig): TransportStatusSnapshot {
  const primaryProviderId = config.WA_PRIMARY_TRANSPORT_PROVIDER;
  const providers = defaultProviderOrder(primaryProviderId);
  const catalogs = defaultProviderStatusCatalogs(providers, primaryProviderId);
  return {
    mode: 'hybrid',
    fallbackActive: false,
    components: providers.map((provider) => {
      const primary = provider.id === primaryProviderId;
      const catalog = catalogs.get(provider.id) ?? defaultProviderStatusCatalog(provider);
      return {
        providerId: provider.id,
        role: primary ? 'primary' as const : 'feature' as const,
        ready: false,
        connected: false,
        state: primary ? 'starting' as const : 'idle' as const,
        ...catalog,
        ...(primary ? {} : { message: `${transportProviderLabel(provider.id)} secondary provider is idle and starts on demand.` })
      };
    })
  };
}

function defaultProviderOrder(primaryProviderId: string): TransportProviderMetadata[] {
  return orderedRuntimeTransportProviders(primaryProviderId, [
    transportProviderMetadataOrDefault(primaryProviderId),
    ...BUILTIN_TRANSPORT_PROVIDERS
  ]).filter((provider, index, all) => all.findIndex((entry) => entry.id === provider.id) === index);
}

function defaultProviderStatusCatalog(
  provider: TransportProviderMetadata
): {
  capabilities: string[];
  features: string[];
  effectiveFeatures: string[];
  coveredByHigherPriorityFeatures?: string[] | undefined;
} {
  const capabilities = [...provider.capabilities];
  const features = transportFeatureMethodNames(provider.capabilities);
  return { capabilities, features, effectiveFeatures: features };
}

function defaultProviderStatusCatalogs(
  providers: readonly TransportProviderMetadata[],
  primaryProviderId: string
): Map<string, ReturnType<typeof defaultProviderStatusCatalog>> {
  const catalogs = new Map<string, ReturnType<typeof defaultProviderStatusCatalog>>();
  const coveredFeatures = new Set<string>();
  for (const provider of providers) {
    const capabilities = [...provider.capabilities];
    const features = transportFeatureMethodNames(provider.capabilities);
    if (provider.id === primaryProviderId) {
      catalogs.set(provider.id, { capabilities, features, effectiveFeatures: features });
    } else {
      const effectiveFeatures = features.filter((methodName) => !coveredFeatures.has(methodName));
      const effectiveSet = new Set(effectiveFeatures);
      const coveredByHigherPriorityFeatures = features.filter((methodName) => !effectiveSet.has(methodName));
      catalogs.set(provider.id, {
        capabilities,
        features,
        effectiveFeatures,
        ...(coveredByHigherPriorityFeatures.length ? { coveredByHigherPriorityFeatures } : {})
      });
    }
    for (const feature of features) {
      coveredFeatures.add(feature);
    }
  }
  return catalogs;
}

function assertInternalAdminRequest(request: FastifyRequest, config: AppConfig): void {
  const configuredToken = config.BOT_INTERNAL_ADMIN_TOKEN.trim();
  if (configuredToken) {
    const header = request.headers['x-wa-bot-admin-token'];
    const actual = Array.isArray(header) ? header[0] : header;
    if (actual !== configuredToken) {
      throw Object.assign(new Error('Invalid runtime admin token.'), { statusCode: 401 });
    }
    return;
  }

  if (!isLoopbackAddress(request.ip)) {
    throw Object.assign(new Error('Runtime admin actions require BOT_INTERNAL_ADMIN_TOKEN for non-loopback callers.'), {
      statusCode: 403
    });
  }
}

function isLoopbackAddress(address: string): boolean {
  return address === '127.0.0.1' ||
    address === '::1' ||
    address === '::ffff:127.0.0.1' ||
    address === 'localhost';
}
