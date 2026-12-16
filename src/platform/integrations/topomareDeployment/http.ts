import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PIWIGO_ALBUM_UPLOAD_OBSERVED_ACTION } from '@topomare/contracts';
import type { DeploymentIntegration } from '../deploymentIntegration';
import { z } from 'zod';
import type { TopomareBrowserRegistrationService } from '../topomareBrowserRegistration/service';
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
import {
  TopomareRegistrationLinkHttpError,
  type TopomareRegistrationLinkService
} from '../topomareRegistrationLink/service';
import {
  TopomareMfaWhatsappAuthenticationError,
  TopomareMfaWhatsappHttpError,
  type TopomareMfaWhatsappService
} from '../topomareMfaWhatsapp/service';
/** The Topomare deployment's routes on the account runtime's internal HTTP server (moved from httpServer.ts). */
export interface TopomareDeploymentServices {
  accountAdapter?: import('../deploymentAdapter').AccountAdapter | undefined;
  piwigoGalleryCallback?: PiwigoGalleryCallbackService | undefined;
  topomareRegistrationLink?: TopomareRegistrationLinkService | undefined;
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
  if (input.accountAdapter) {
    input.accountAdapter(server, Object.freeze({
      codes: input.topomareMfaWhatsapp, links: input.topomareRegistrationLink,
      registration: input.topomareBrowserRegistration, ready: input.topomareMfaWhatsappTransportReady,
      errors: { AuthenticationError: PiwigoGalleryCallbackAuthenticationError,
        DeliveryError: TopomareMfaWhatsappHttpError, Unauthorized: TopomareMfaWhatsappAuthenticationError,
        LinkError: TopomareRegistrationLinkHttpError, ValidationError: z.ZodError }
    }));
  }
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
