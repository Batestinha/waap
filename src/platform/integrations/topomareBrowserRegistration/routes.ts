import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { PiwigoGalleryCallbackAuthenticationError, type PiwigoGalleryCallbackPrincipal } from '../piwigoGalleryCallback/tokenVerifier';
import { TopomareMfaWhatsappHttpError } from '../topomareMfaWhatsapp/service';
import { TOPOMARE_BROWSER_BODY_LIMIT_BYTES, TOPOMARE_BROWSER_MEMBERSHIP_PATH, TOPOMARE_BROWSER_OTP_PATH, TOPOMARE_WHATSAPP_READINESS_PATH, TOPOMARE_BROWSER_READINESS_PATH, type TopomareBrowserRegistrationService } from './service';

export function registerTopomareBrowserRegistrationRoutes(server: FastifyInstance, service: TopomareBrowserRegistrationService): void {
  void server.register(async routes => {
    const principals = new WeakMap<FastifyRequest, PiwigoGalleryCallbackPrincipal>();
    routes.addHook('onSend', async (_request, reply, payload) => {
      void reply.header('cache-control', 'no-store').header('pragma', 'no-cache').header('x-content-type-options', 'nosniff');
      return payload;
    });
    routes.setErrorHandler((error, _request, reply) => {
      if (error instanceof PiwigoGalleryCallbackAuthenticationError) return reply.code(401).send({ error: 'unauthorized' });
      if (error instanceof TopomareMfaWhatsappHttpError) {
        if (error.retryAfterSeconds !== undefined) void reply.header('retry-after', String(error.retryAfterSeconds));
        return reply.code(error.statusCode).send({ error: error.publicCode });
      }
      const statusCode = (error as { statusCode?: number }).statusCode;
      if (statusCode === 413) return reply.code(413).send({ error: 'payload_too_large' });
      if (error instanceof z.ZodError || statusCode === 400) return reply.code(400).send({ error: 'invalid_request' });
      return reply.code(503).send({ error: 'service_unavailable' });
    });
    for (const url of [TOPOMARE_WHATSAPP_READINESS_PATH, TOPOMARE_BROWSER_READINESS_PATH]) routes.get(url, { onRequest: async request => {
      principals.set(request, await service.authenticate(exactHeader(request, 'authorization')));
    } }, async request => {
      const principal = principals.get(request);
      if (!principal) throw new PiwigoGalleryCallbackAuthenticationError();
      if (url === TOPOMARE_BROWSER_READINESS_PATH) return service.browserReadiness(principal);
      await service.assertReady(principal);
      return { schemaVersion: 1, ready: true };
    });
    for (const path of [TOPOMARE_BROWSER_MEMBERSHIP_PATH, TOPOMARE_BROWSER_OTP_PATH]) {
      routes.post(path, { bodyLimit: TOPOMARE_BROWSER_BODY_LIMIT_BYTES, onRequest: async request => {
        principals.set(request, await service.authenticate(exactHeader(request, 'authorization')));
        if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(exactHeader(request, 'content-type') ?? '')) {
          throw new TopomareMfaWhatsappHttpError(415, 'unsupported_media_type');
        }
        // Validate transport before processing any identity or proof material.
        await service.assertReady(principals.get(request)!);
      } }, async request => {
        const principal = principals.get(request);
        if (!principal) throw new PiwigoGalleryCallbackAuthenticationError();
        return path === TOPOMARE_BROWSER_MEMBERSHIP_PATH
          ? service.membership(request.body, principal)
          : service.deliver(request.body, exactHeader(request, 'idempotency-key'), principal);
      });
    }
  });
}

function exactHeader(request: FastifyRequest, name: string): string | undefined {
  const values: string[] = [];
  for (let i = 0; i < request.raw.rawHeaders.length; i += 2) {
    if (request.raw.rawHeaders[i]?.toLowerCase() === name) values.push(request.raw.rawHeaders[i + 1] ?? '');
  }
  return values.length === 1 ? values[0] : undefined;
}
