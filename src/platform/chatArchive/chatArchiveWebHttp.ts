import { timingSafeEqual } from 'node:crypto';
import type { FastifyError, FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { PiwigoGalleryCallbackAuthenticationError, PiwigoGalleryCallbackTokenVerifier } from '../integrations/piwigoGalleryCallback/tokenVerifier';
import { parseCanonicalHttpsIssuer } from '../identity/clientCredentialsTokenProvider';
import { ChatArchiveWebError, type ChatArchiveWebService } from './chatArchiveWebService';
import { isChatArchiveExportMessageLimitError, isChatArchiveExportRenderLimitError, isChatArchiveExportTooLargeError, isChatArchiveExportPartLimitError } from './chatArchiveExportService';
import { CREW_RELAY_HEADER, CREW_RETRY_HEADER, CREW_RETRY_UNCLAIMED } from '../governance/crews/crewRoles';
import { chatArchiveBackendRequestSchema, chatArchiveWebRequestSchema } from './chatArchiveWebContracts';

export const CHAT_ARCHIVE_WEB_PATH = '/v1/internal/topomare-chatarchive/read';
export const CHAT_ARCHIVE_CREW_ROLE = 'chat-archive';
export const CHAT_ARCHIVE_WEB_AUDIENCE = 'wabp-chatarchive';
export interface ChatArchiveWebOidcConfig { issuer: string; audience: string; clientId: string }
export function createChatArchiveWebTokenVerifier(config: ChatArchiveWebOidcConfig): PiwigoGalleryCallbackTokenVerifier {
  if (config.audience !== CHAT_ARCHIVE_WEB_AUDIENCE || !config.clientId.trim()) throw new Error('Archive requires its dedicated machine audience and client.');
  return new PiwigoGalleryCallbackTokenVerifier({ ...config, issuer: parseCanonicalHttpsIssuer(config.issuer) });
}

/**
 * WABP's own archive site: the operator console's member site calls with the installation's internal bot token
 * (Authorization: Bearer <token>). No token configured means no caller is accepted.
 */
export function internalTokenVerifier(token: string): Pick<PiwigoGalleryCallbackTokenVerifier, 'authenticateAuthorizationHeader'> {
  const expected = Buffer.from(token.trim());
  return {
    async authenticateAuthorizationHeader(header: string | undefined) {
      const presented = Buffer.from(/^Bearer ([^\s]+)$/u.exec(header ?? '')?.[1] ?? '');
      if (!expected.length || presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
        throw new PiwigoGalleryCallbackAuthenticationError();
      }
      return { issuer: 'wabp-internal', audience: CHAT_ARCHIVE_WEB_AUDIENCE, clientId: 'wabp-operator-console', subject: 'wabp-operator-console' };
    }
  } as Pick<PiwigoGalleryCallbackTokenVerifier, 'authenticateAuthorizationHeader'>;
}

/** Register only when the server-owned account/runtime/scopes and dedicated OIDC
 * machine identity have been configured. The browser never selects a runtime. */
export function registerChatArchiveWebRoute(server: FastifyInstance, input: {
  service: Pick<ChatArchiveWebService, 'read'>;
  verifier: Pick<PiwigoGalleryCallbackTokenVerifier, 'authenticateAuthorizationHeader'>;
  allowLegacyV1?: boolean | undefined;
  crewService?: (() => Promise<Pick<ChatArchiveWebService, 'read'> | undefined>) | undefined;
}): void {
  void server.register(async routes => {
    routes.addHook('onSend', async (_request, reply, payload) => {
      void reply.header('cache-control', 'no-store').header('pragma', 'no-cache').header('x-content-type-options', 'nosniff');
      return payload;
    });
    routes.setErrorHandler((error: FastifyError, _request, reply) => {
      if (isChatArchiveExportMessageLimitError(error) || isChatArchiveExportRenderLimitError(error)
        || isChatArchiveExportTooLargeError(error) || isChatArchiveExportPartLimitError(error)) {
        return reply.code(422).send({ error: { code: 'export_too_large', message: 'Choose a narrower date range for this export.' } });
      }
      const failure = error instanceof PiwigoGalleryCallbackAuthenticationError
        ? { status: 401, code: 'unauthorized', message: 'Machine authentication is required.' }
        : error instanceof ChatArchiveWebError
          ? { status: error.statusCode, code: error.publicCode, message: error.message }
          : error instanceof z.ZodError || error.statusCode === 400
            ? { status: 400, code: 'invalid_request', message: 'The archive request is invalid.' }
            : error.statusCode === 413
              ? { status: 413, code: 'payload_too_large', message: 'The archive request is too large.' }
              : { status: 503, code: 'service_unavailable', message: 'The archive is temporarily unavailable.' };
      return reply.code(failure.status).send({ error: { code: failure.code, message: failure.message } });
    });
    routes.post(CHAT_ARCHIVE_WEB_PATH, { bodyLimit: 16 * 1024, onRequest: async request => {
      await input.verifier.authenticateAuthorizationHeader(exactRawHeader(request, 'authorization'));
      const contentType = exactRawHeader(request, 'content-type');
      if (typeof contentType !== 'string' || !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(contentType)) throw new ChatArchiveWebError(415, 'unsupported_media_type', 'A JSON request is required.');
    } }, async (request, reply) => {
      const payload = input.allowLegacyV1
        ? z.union([chatArchiveBackendRequestSchema, chatArchiveWebRequestSchema]).parse(request.body)
        : chatArchiveBackendRequestSchema.parse(request.body);
      const role = request.headers[CREW_RELAY_HEADER];
      // The Topomare gateway also carries this path over the shared login-codes relay.
      const relayed = role === CHAT_ARCHIVE_CREW_ROLE || role === 'login-codes';
      const service = relayed ? await input.crewService?.().catch(() => undefined) : input.service;
      if (!service) return reply.header(CREW_RETRY_HEADER, CREW_RETRY_UNCLAIMED).code(503)
        .send({ error: { code: 'service_unavailable', message: 'The archive is temporarily unavailable.' } });
      const result = await service.read(payload);
      if (result.kind === 'json') return reply.send(result.body);
      const filename = result.filename.replace(/[\r\n"\\\x00-\x1f\x7f]/gu, '_').slice(0, 180);
      return reply.header('content-type', result.mimeType).header('content-disposition', `attachment; filename="${filename.replace(/[^\x20-\x7e]/gu, '_')}"; filename*=UTF-8''${encodeURIComponent(filename)}`).header('content-length', result.buffer.length).header('content-security-policy', "default-src 'none'; sandbox").send(result.buffer);
    });
  });
}
function exactRawHeader(request: FastifyRequest, name: string): string | undefined {
  const values: string[] = [];
  for (let i = 0; i < request.raw.rawHeaders.length; i += 2) if (request.raw.rawHeaders[i]?.toLowerCase() === name) values.push(request.raw.rawHeaders[i + 1] ?? '');
  return values.length === 1 ? values[0] : undefined;
}
