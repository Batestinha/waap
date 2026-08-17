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
  execute(actionId: string, body: unknown): Promise<unknown>;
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
}) {
  const server = fastify({ logger: false });
  void server.register(cors);

  server.get('/health', async () => ({
    ok: true,
    runtime: runtimeKind(input.config)
  }));

  server.get('/ready', async (_request, reply) => {
    const status = await runtimeStatusFor(input.config, input.runtimeStatus);
    const ok = status.whatsappReady;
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
    return {
      ok: true,
      actionId,
      result: await input.runtimeActions.execute(actionId, request.body ?? {})
    };
  });

  if (input.piwigoGalleryCallback) {
    registerPiwigoGalleryCallbackRoute(server, input.piwigoGalleryCallback);
  }

  return server;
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
