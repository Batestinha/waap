import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerChatArchiveWebRoute } from '../src/platform/chatArchive/chatArchiveWebHttp';
import { ChatArchiveExportMessageLimitError } from '../src/platform/chatArchive/chatArchiveExportService';
import { PiwigoGalleryCallbackAuthenticationError } from '../src/platform/integrations/piwigoGalleryCallback/tokenVerifier';
const actor = { issuer: 'https://id.example/realms/topomare', subject: 'subject', topomareUserId: '2d6f9204-3713-4f98-8b7d-4d94762bde88' };
describe('archive dedicated internal route', () => {
  it('requires the centrally authorized envelope by default', async () => {
    const server = Fastify(); const read = vi.fn(async () => ({ kind: 'json', body: { schemaVersion: 1, scopes: [], personal: { available: false } } }));
    registerChatArchiveWebRoute(server, { service: { read } as never,
      verifier: { authenticateAuthorizationHeader: async () => ({ issuer: actor.issuer, clientId: 'chatarchive', audience: 'wabp-chatarchive', subject: 'machine' }) } });
    const input = { method: 'POST' as const, url: '/v1/internal/topomare-chatarchive/read', headers: { authorization: 'Bearer valid' } };
    expect((await server.inject({ ...input, payload: { schemaVersion: 1, op: 'catalog', actor } })).statusCode).toBe(400);
    expect(read).not.toHaveBeenCalled();
    expect((await server.inject({ ...input, payload: { schemaVersion: 2, request: { schemaVersion: 1, op: 'catalog', actor },
      authorization: { installationId: 'installation', identityIds: ['identity'], scopeIds: ['scope'], expiresAt: '2099-01-01T00:00:00Z' } } })).statusCode).toBe(200);
    await server.close();
  });
  it('serves authenticated crew relay requests through the configured archive authority', async () => {
    const server = Fastify();
    const direct = vi.fn(async () => ({ kind: 'json' as const, body: { schemaVersion: 1 as const, scopes: [], personal: { available: false } } }));
    const standby = vi.fn(async () => ({ kind: 'json' as const, body: { schemaVersion: 1 as const, scopes: [], personal: { available: true } } }));
    const crewService = vi.fn(async (): Promise<{ read: typeof standby } | undefined> => ({ read: standby }));
    registerChatArchiveWebRoute(server, { service: { read: direct }, crewService,
      verifier: { authenticateAuthorizationHeader: async header => {
        if (header !== 'Bearer valid') throw new PiwigoGalleryCallbackAuthenticationError();
        return { issuer: actor.issuer, clientId: 'chatarchive', audience: 'wabp-chatarchive', subject: 'machine' };
      } } });
    try {
      const input = { method: 'POST' as const, url: '/v1/internal/topomare-chatarchive/read',
        payload: { schemaVersion: 2, request: { schemaVersion: 1, op: 'catalog', actor },
          authorization: { installationId: 'installation', identityIds: ['identity'], scopeIds: ['scope'], expiresAt: '2099-01-01T00:00:00Z' } } };
      expect((await server.inject({ ...input, headers: { 'wabp-crew-relay': 'login-codes' } })).statusCode).toBe(401);
      expect(crewService).not.toHaveBeenCalled();
      expect((await server.inject({ ...input, headers: { authorization: 'Bearer valid' } })).json().personal.available).toBe(false);
      for (const role of ['login-codes', 'chat-archive']) {
        const response = await server.inject({ ...input, headers: { authorization: 'Bearer valid', 'wabp-crew-relay': role } });
        expect(response.statusCode).toBe(200);
        expect(response.json().personal.available).toBe(true);
      }
      crewService.mockResolvedValueOnce(undefined);
      const refused = await server.inject({ ...input, headers: { authorization: 'Bearer valid', 'wabp-crew-relay': 'chat-archive' } });
      expect(refused.statusCode).toBe(503);
      expect(refused.headers['wabp-crew-retry']).toBe('unclaimed');
      expect(direct).toHaveBeenCalledTimes(1);
      expect(standby).toHaveBeenCalledTimes(2);
    } finally {
      await server.close();
    }
  });
  it('requires machine authentication before it parses or executes browser actor input', async () => {
    const server = Fastify(); const read = vi.fn();
    registerChatArchiveWebRoute(server, { allowLegacyV1: true, service: { read }, verifier: { authenticateAuthorizationHeader: vi.fn(async () => { throw new PiwigoGalleryCallbackAuthenticationError(); }) } });
    const result = await server.inject({ method: 'POST', url: '/v1/internal/topomare-chatarchive/read', payload: { schemaVersion: 1, op: 'catalog', actor } });
    expect(result.statusCode).toBe(401); expect(read).not.toHaveBeenCalled();
    expect(result.headers['cache-control']).toBe('no-store');
    await server.close();
  });
  it('returns a safe actionable response when the shared renderer refuses an oversized export', async () => {
    const server = Fastify();
    const failure = new ChatArchiveExportMessageLimitError({ filename: 'private-title.html', mimeType: 'text/html', chatTitle: 'private title', format: 'html', totalMessageCount: 9000, maxMessages: 5000 });
    registerChatArchiveWebRoute(server, { allowLegacyV1: true, service: { read: async () => { throw failure; } }, verifier: { authenticateAuthorizationHeader: async () => ({ issuer: actor.issuer, clientId: 'chatarchive', audience: 'wabp-chatarchive', subject: 'machine' }) } });
    const result = await server.inject({ method: 'POST', url: '/v1/internal/topomare-chatarchive/read', headers: { authorization: 'Bearer valid' }, payload: { schemaVersion: 1, op: 'export', actor, selection: { personal: true }, chatId: 'private', format: 'html' } });
    expect(result.statusCode).toBe(422);
    expect(result.json()).toEqual({ error: { code: 'export_too_large', message: 'Choose a narrower date range for this export.' } });
    expect(result.body).not.toContain('private title');
    await server.close();
  });
  it('sends binary exports with safe names, no-store and exact length', async () => {
    const server = Fastify();
    registerChatArchiveWebRoute(server, { allowLegacyV1: true, service: { read: vi.fn(async () => ({ kind: 'binary' as const, buffer: Buffer.from('archive'), mimeType: 'text/html', filename: 'unsafe\r\nname.html' })) }, verifier: { authenticateAuthorizationHeader: vi.fn(async () => ({ issuer: actor.issuer, clientId: 'chatarchive', audience: 'wabp-chatarchive', subject: 'machine' })) } });
    const result = await server.inject({ method: 'POST', url: '/v1/internal/topomare-chatarchive/read', headers: { authorization: 'Bearer valid' }, payload: { schemaVersion: 1, op: 'export', actor, selection: { personal: true }, chatId: 'private', format: 'html' } });
    expect(result.statusCode).toBe(200); expect(result.body).toBe('archive'); expect(result.headers['content-length']).toBe('7'); expect(result.headers['content-disposition']).not.toMatch(/[\r\n]/u); expect(result.headers['x-content-type-options']).toBe('nosniff');
    await server.close();
  });
});
