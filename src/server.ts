import cors from '@fastify/cors';
import fastify from 'fastify';
import type { AppConfig } from './config';
import type { CalendarService } from './calendar/calendarService';

export function createServer(input: { config: AppConfig; calendar: CalendarService }) {
  const server = fastify({ logger: false });
  void server.register(cors);

  server.get('/health', async () => ({
    ok: true,
    runtime: input.config.ENABLE_WHATSAPP_RUNTIME ? 'whatsapp-web.js' : 'mock'
  }));

  server.get('/calendar/scope/:token', async (request, reply) => {
    const { token } = request.params as { token: string };
    const ics = await input.calendar.renderScopeFeed(token);
    if (!ics) {
      reply.code(404);
      return 'Calendar feed not found.';
    }
    reply.header('content-type', 'text/calendar; charset=utf-8');
    return ics;
  });

  server.get('/calendar/group/:token', async (request, reply) => {
    const { token } = request.params as { token: string };
    const ics = await input.calendar.renderGroupFeed(token);
    if (!ics) {
      reply.code(404);
      return 'Calendar feed not found.';
    }
    reply.header('content-type', 'text/calendar; charset=utf-8');
    return ics;
  });

  return server;
}
