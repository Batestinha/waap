import cors from '@fastify/cors';
import fastify, { type FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../../platform/config/runtimeConfig';

const runtimeActionParamsSchema = z.object({
  actionId: z.string().min(1)
});

export interface RuntimeAdminActionRegistry {
  execute(actionId: string, body: unknown): Promise<unknown>;
}

export type RuntimeKind = 'whatsapp-web.js' | 'mock';
export type RuntimeReadinessState = 'starting' | 'ready' | 'disconnected' | 'failed' | 'mock';

export interface RuntimeStatus {
  runtime: RuntimeKind;
  whatsAppSessionId: string;
  runtimeBindingId: string;
  botProfileId: string;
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
  receivedAt: string;
  expiresAt?: string | undefined;
}

export interface RuntimeQrCodeStatus {
  value: string;
  receivedAt: string;
  matrix: string[];
}

export function createServer(input: {
  config: AppConfig;
  runtimeActions?: RuntimeAdminActionRegistry | undefined;
  runtimeStatus?: (() => RuntimeStatus) | undefined;
}) {
  const server = fastify({ logger: false });
  void server.register(cors);

  server.get('/health', async () => ({
    ok: true,
    runtime: runtimeKind(input.config)
  }));

  server.get('/ready', async (_request, reply) => {
    const status = input.runtimeStatus?.() ?? defaultRuntimeStatus(input.config);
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
      ...(input.runtimeStatus?.() ?? defaultRuntimeStatus(input.config))
    };
  });

  server.get('/internal/whatsapp/connection', async (request) => {
    assertInternalAdminRequest(request, input.config);
    return {
      ok: true,
      ...(input.runtimeStatus?.() ?? defaultRuntimeStatus(input.config))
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

function defaultRuntimeStatus(config: AppConfig): RuntimeStatus {
  const whatsappEnabled = config.ENABLE_WHATSAPP_RUNTIME;
  return {
    runtime: runtimeKind(config),
    whatsAppSessionId: config.WHATSAPP_SESSION_ID,
    runtimeBindingId: config.RUNTIME_BINDING_ID,
    botProfileId: config.BOT_PROFILE_ID,
    whatsappEnabled,
    whatsappReady: !whatsappEnabled,
    state: whatsappEnabled ? 'starting' : 'mock'
  };
}

function runtimeKind(config: AppConfig): RuntimeKind {
  return config.ENABLE_WHATSAPP_RUNTIME ? 'whatsapp-web.js' : 'mock';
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
