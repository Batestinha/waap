import type { DeploymentIntegration } from '../../platform/integrations/deploymentIntegration';
import { registerChatArchiveWebRoute } from '../../platform/chatArchive/chatArchiveWebHttp';
import cors from '@fastify/cors';
import fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest
} from 'fastify';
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
import type { PluginRuntimeActivationSnapshot } from '../../platform/pluginRuntime/runtime/pluginRuntimeActivationSession';
import {
  CREW_RELAY_HEADER,
  CREW_ROLE_ENDPOINT_PATH,
  crewRoleStatus,
  type CrewRoleServingRecorder,
  type CrewStanding
} from '../../platform/governance/crews/crewRoles';

/** This bot's place in its crew, for the crew relay's health checks and the record of a standby serving (crewRoles.ts). */
export interface RuntimeCrewInput {
  bindingId: string;
  standing: () => Promise<CrewStanding>;
  serving?: Pick<CrewRoleServingRecorder, 'served'> | undefined;
  /** Roles an operator took this bot out of by hand (Bot crews page): it answers the relay not ready for them. */
  drained?: (() => Promise<readonly string[]>) | undefined;
  /** Notes the relay's contact (its checks and the requests it sends) for the Bot crews page. */
  contact?: { relayChecked(): void; relayed(): void } | undefined;
}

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
  chatArchiveWeb?: Parameters<typeof registerChatArchiveWebRoute>[1] | undefined;
  /** A deployment's own integrations (deploymentIntegrations.ts); they add their routes here. */
  deploymentIntegrations?: readonly DeploymentIntegration[] | undefined;
  crew?: RuntimeCrewInput | undefined;
}) {
  const server = fastify({ logger: false });
  void server.register(cors);
  registerCrewRoleRoutes(server, input.crew, input.deploymentIntegrations ?? []);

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
    if ((input.deploymentIntegrations ?? []).some((integration) => integration.reservedActionIds?.includes(actionId))) {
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

  for (const integration of input.deploymentIntegrations ?? []) integration.registerRoutes?.(server);
  if (input.chatArchiveWeb) registerChatArchiveWebRoute(server, input.chatArchiveWeb);
  return server;
}

/**
 * The crew relay's health check (`GET /.well-known/wabp-crew-role?role=<role>`): whether this bot can serve a crew
 * role now and how much the relay should prefer it. A request the relay forwarded carries its header; a standby that
 * serves one records it (best effort, never in the request's way).
 */
function registerCrewRoleRoutes(
  server: FastifyInstance,
  crew: RuntimeCrewInput | undefined,
  integrations: readonly DeploymentIntegration[]
): void {
  const roles = new Map<string, () => Promise<boolean>>();
  for (const integration of integrations) {
    for (const [role, ready] of Object.entries(integration.crewRoles ?? {})) roles.set(role, ready);
  }
  server.get(CREW_ROLE_ENDPOINT_PATH, async (request, reply) => {
    const role = (request.query as { role?: unknown } | undefined)?.role;
    const roleReady = typeof role === 'string' ? roles.get(role) : undefined;
    void reply.header('cache-control', 'no-store');
    if (!crew || typeof role !== 'string' || !roleReady) return reply.code(404).send({ error: 'unknown_role' });
    crew.contact?.relayChecked();
    return reply.code(200).send(await crewRoleStatus({
      bindingId: crew.bindingId, role, standing: crew.standing, roleReady, ...(crew.drained ? { drained: crew.drained } : {})
    }));
  });
  if (!crew || (!crew.serving && !crew.contact)) return;
  const { serving, contact, standing } = crew;
  server.addHook('onRequest', async (request) => {
    const role = request.headers[CREW_RELAY_HEADER];
    if (typeof role !== 'string' || !roles.has(role)) return;
    contact?.relayed();
    if (serving) void standing().then((current) => serving.served(role, current)).catch(() => undefined);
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
