import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PIWIGO_ALBUM_UPLOAD_OBSERVED_ACTION } from '@topomare/contracts';
import type { DeploymentIntegration } from '../deploymentIntegration';
import { z } from 'zod';
import type { TopomareBrowserRegistrationService } from '../topomareBrowserRegistration/service';
import { registerTopomareBrowserRegistrationRoutes } from '../topomareBrowserRegistration/routes';
import {
  PIWIGO_GALLERY_CALLBACK_BODY_LIMIT_BYTES,
  PIWIGO_GALLERY_CALLBACK_PATH,
  PiwigoGalleryCallbackHttpError,
  type PiwigoGalleryCallbackService
} from '../piwigoGalleryCallback/service';
import {
  PiwigoGalleryCallbackAuthenticationError,
  type PiwigoGalleryCallbackPrincipal
} from '../piwigoGalleryCallback/tokenVerifier';
import { TOPOMARE_REGISTRATION_LINK_PATH } from '../topomareRegistrationLink/config';
import {
  TOPOMARE_PROVIDER_SIGN_IN_NOTICE_BODY_LIMIT_BYTES,
  TOPOMARE_PROVIDER_SIGN_IN_NOTICE_PATH,
  TopomareProviderSignInNoticeHttpError,
  type TopomareProviderSignInNoticeService
} from '../topomareProviderSignInNotice/service';
import {
  TOPOMARE_REGISTRATION_LINK_BODY_LIMIT_BYTES,
  TopomareRegistrationLinkHttpError,
  type TopomareRegistrationLinkService
} from '../topomareRegistrationLink/service';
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
} from '../topomareMfaWhatsapp/service';
import {
  TOPOMARE_MFA_RUNTIME_READINESS_HOST,
  TOPOMARE_MFA_RUNTIME_READINESS_PATH
} from '../topomareMfaWhatsapp/releaseReceipt';
import { CREW_RETRY_HEADER, CREW_RETRY_UNCLAIMED } from '../../governance/crews/crewRoles';

/** The Topomare deployment's routes on the account runtime's internal HTTP server (moved from httpServer.ts). */
export interface TopomareDeploymentServices {
  piwigoGalleryCallback?: PiwigoGalleryCallbackService | undefined;
  topomareRegistrationLink?: TopomareRegistrationLinkService | undefined;
  topomareProviderSignInNotice?: TopomareProviderSignInNoticeService | undefined;
  topomareBrowserRegistration?: TopomareBrowserRegistrationService | undefined;
  topomareMfaWhatsapp?: TopomareMfaWhatsappService | undefined;
  topomareMfaWhatsappTransportReady?: (() => Promise<boolean>) | undefined;
  /** Crew roles this bot can serve (see DeploymentIntegration.crewRoles). */
  crewRoles?: Readonly<Record<string, () => Promise<boolean>>> | undefined;
}

/** The Topomare deployment as one integration of the account runtime, from whichever of its services are configured. */
export function topomareDeploymentIntegration(services: TopomareDeploymentServices): DeploymentIntegration {
  return {
    id: 'topomare',
    // The gallery's upload observation arrives only through its authenticated callback route.
    reservedActionIds: [PIWIGO_ALBUM_UPLOAD_OBSERVED_ACTION],
    registerRoutes: (server) => registerTopomareDeploymentRoutes(server, services),
    ...(services.crewRoles ? { crewRoles: services.crewRoles } : {})
  };
}

export function registerTopomareDeploymentRoutes(server: FastifyInstance, input: TopomareDeploymentServices): void {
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
      // Refused before the service took the request (no delivery claimed): the crew relay may ask another bot.
      if (!serviceOwnedRequests.has(request)) void reply.header(CREW_RETRY_HEADER, CREW_RETRY_UNCLAIMED);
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
