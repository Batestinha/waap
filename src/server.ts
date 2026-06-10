import cors from '@fastify/cors';
import fastify from 'fastify';
import type { AppConfig } from './config';

export function createServer(input: { config: AppConfig }) {
  const server = fastify({ logger: false });
  void server.register(cors);

  server.get('/health', async () => ({
    ok: true,
    runtime: input.config.ENABLE_WHATSAPP_RUNTIME ? 'whatsapp-web.js' : 'mock'
  }));

  return server;
}
