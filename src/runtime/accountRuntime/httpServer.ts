import cors from '@fastify/cors';
import fastify, { type FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../../platform/config/runtimeConfig';
import type { TransportProviderRuntimeId, TransportStatusSnapshot } from '../../platform/transport/transportTypes';
import {
  BUILTIN_TRANSPORT_PROVIDERS,
  orderedRuntimeTransportProviders,
  transportProviderLabel,
  transportProviderMetadataOrDefault,
  type TransportProviderMetadata
} from '../../platform/transport/providerRegistry';
import { transportFeatureMethodNames } from '../../platform/transport/capabilities';

const runtimeActionParamsSchema = z.object({
  actionId: z.string().min(1)
});

export interface RuntimeAdminActionRegistry {
  execute(actionId: string, body: unknown): Promise<unknown>;
}

export type RuntimeKind = 'hybrid' | 'mock';
export type RuntimeReadinessState = 'starting' | 'ready' | 'disconnected' | 'failed' | 'mock';

export interface RuntimeStatus {
  runtime: RuntimeKind;
  transport: TransportStatusSnapshot;
  whatsAppSessionId: string;
  runtimeBindingId: string;
  whatsAppAccountId: string;
  whatsappEnabled: boolean;
  whatsappReady: boolean;
  state: RuntimeReadinessState;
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
}) {
  const server = fastify({ logger: false });
  void server.register(cors);

  server.get('/health', async () => ({
    ok: true,
    runtime: runtimeKind(input.config)
  }));

  server.get('/ready', async (_request, reply) => {
    const status = await runtimeStatusFor(input.config, input.runtimeStatus);
    const ok = !status.whatsappEnabled || status.whatsappReady;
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

  server.get('/internal/whatsapp/connection', async (request) => {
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
    return {
      ok: true,
      actionId,
      result: await input.runtimeActions.execute(actionId, request.body ?? {})
    };
  });

  return server;
}

export function defaultRuntimeStatus(config: AppConfig): RuntimeStatus {
  const whatsappEnabled = config.ENABLE_WHATSAPP_RUNTIME;
  return {
    runtime: runtimeKind(config),
    transport: defaultTransportStatus(config),
    whatsAppSessionId: config.WHATSAPP_SESSION_ID,
    runtimeBindingId: config.RUNTIME_BINDING_ID,
    whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID,
    whatsappEnabled,
    whatsappReady: !whatsappEnabled,
    state: whatsappEnabled ? 'starting' : 'mock'
  };
}

async function runtimeStatusFor(
  config: AppConfig,
  provider?: (() => RuntimeStatus | Promise<RuntimeStatus>) | undefined
): Promise<RuntimeStatus> {
  return await (provider?.() ?? defaultRuntimeStatus(config));
}

export function runtimeKind(config: AppConfig): RuntimeKind {
  if (!config.ENABLE_WHATSAPP_RUNTIME) {
    return 'mock';
  }
  return 'hybrid';
}

export function defaultTransportStatus(config: AppConfig): TransportStatusSnapshot {
  const mode = config.ENABLE_WHATSAPP_RUNTIME ? 'hybrid' : 'mock';
  if (mode === 'hybrid') {
    const primaryProviderId = config.WA_PRIMARY_TRANSPORT_PROVIDER;
    const providers = defaultProviderOrder(primaryProviderId);
    const catalogs = defaultProviderStatusCatalogs(providers, primaryProviderId);
    return {
      mode,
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
  return {
    mode,
    activeProviderId: 'mock',
    fallbackActive: false,
    components: [
      {
        providerId: 'mock',
        role: 'mock',
        ready: true,
        connected: true,
        state: 'mock',
        capabilities: [...transportProviderMetadataOrDefault('mock').capabilities],
        features: transportFeatureMethodNames(transportProviderMetadataOrDefault('mock').capabilities),
        effectiveFeatures: transportFeatureMethodNames(transportProviderMetadataOrDefault('mock').capabilities)
      }
    ]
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
    if (provider.id === primaryProviderId || provider.kind === 'mock') {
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
