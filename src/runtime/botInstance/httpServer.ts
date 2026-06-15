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

export function createServer(input: { config: AppConfig; runtimeActions?: RuntimeAdminActionRegistry | undefined }) {
  const server = fastify({ logger: false });
  void server.register(cors);

  server.get('/health', async () => ({
    ok: true,
    runtime: input.config.ENABLE_WHATSAPP_RUNTIME ? 'whatsapp-web.js' : 'mock'
  }));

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
