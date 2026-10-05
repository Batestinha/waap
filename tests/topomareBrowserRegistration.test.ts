import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { TopomareBrowserRegistrationService } from '../src/platform/integrations/topomareBrowserRegistration/service';
import { registerTopomareBrowserRegistrationRoutes } from '../src/platform/integrations/topomareBrowserRegistration/routes';
import { PiwigoGalleryCallbackAuthenticationError } from '../src/platform/integrations/piwigoGalleryCallback/tokenVerifier';

const principal = { audience: 'topomare-api', issuer: 'https://auth.topomare.pt/realms/topomare', clientId: 'provisioner', subject: 'machine' };
const config = { ...principal, audience: 'topomare-api', providerNamespace: 'wabp' };
const body = { schemaVersion: 1, idempotencyKey: 'otp:draft:1', draftId: 'draft', whatsappNumber: '+351900000001', code: '01234567', locale: 'pt-PT', expiresAt: '2026-09-19T12:05:00.000Z' };
function fixture(scopes = [{ installationId: 'installation', scopeId: 'scope', label: 'Coast' }], ready = true,
  now: () => Date = () => new Date('2026-09-19T12:00:00.000Z')) {
  const process = vi.fn(async () => undefined);
  const membership = vi.fn(async () => scopes);
  const beginRequestDeadline = vi.fn(() => 4500);
  const service = new TopomareBrowserRegistrationService({ config, tokenVerifier: {
    authenticateAuthorizationHeader: async (header: string | undefined) => { if (header !== 'Bearer provisioner') throw new PiwigoGalleryCallbackAuthenticationError(); return principal; }
  } as never, identities: { resolveSensitiveStableIdentityReference: async () => ({ identityId: 'identity', phoneNumber: '351900000001', deliveryChatId: '123@lid' }) as never },
    isKnownContact: async () => true, eligibleScopes: membership, configuredScopes: async () => scopes,
    otp: { process, beginRequestDeadline, releaseReadiness: () => ({}), transportReadyBeforeDeadline: async () => ready } as never,
    transportReady: async () => ready, now
  });
  const server = Fastify({ logger: false });
  registerTopomareBrowserRegistrationRoutes(server, service);
  return { service, server, process, membership, beginRequestDeadline };
}

describe('private browser registration routes', () => {
  it.each([true, false])('checks authenticated delivery readiness without sending or reading membership (ready=%s)', async ready => {
    const h = fixture([], ready);
    try {
      const url = '/v1/internal/topomare-registration/whatsapp-readiness';
      expect((await h.server.inject({ method: 'GET', url })).statusCode).toBe(401);
      const result = await h.server.inject({ method: 'GET', url, headers: { authorization: 'Bearer provisioner' } });
      expect(result.statusCode).toBe(ready ? 200 : 503);
      expect(result.headers['cache-control']).toBe('no-store');
      expect(h.membership).not.toHaveBeenCalled();
      expect(h.process).not.toHaveBeenCalled();
    } finally { await h.server.close(); }
  });
  it('exposes registration readiness only when an effective scope allows registration', async () => {
    for (const scopes of [[], [{ installationId: 'installation', scopeId: 'scope', label: 'Coast' }]]) {
      const h = fixture(scopes);
      try {
        const result = await h.server.inject({ method: 'GET',
          url: '/v1/internal/topomare-registration/browser-readiness',
          headers: { authorization: 'Bearer provisioner' } });
        expect(result.statusCode).toBe(scopes.length ? 200 : 503);
        if (scopes.length) expect(result.json()).toMatchObject({ ready: true, scopes });
        expect(h.membership).not.toHaveBeenCalled();
        expect(h.process).not.toHaveBeenCalled();
      } finally { await h.server.close(); }
    }
  });
  it('rejects readiness probes when the linked transport is unavailable without reading membership or sending', async () => {
    const h = fixture([], false);
    try {
      for (const operation of ['membership', 'otp']) {
        const response = await h.server.inject({ method: 'POST', url: `/v1/internal/topomare-registration/${operation}`,
          headers: { authorization: 'Bearer provisioner', 'idempotency-key': 'browser-registration-readiness-v1' }, payload: { schemaVersion: 0 } });
        expect(response.statusCode).toBe(503);
        expect(response.json()).toEqual({ error: 'service_unavailable' });
      }
      expect(h.membership).not.toHaveBeenCalled();
      expect(h.process).not.toHaveBeenCalled();
    } finally { await h.server.close(); }
  });

  it('answers authenticated readiness probes before any identity lookup or delivery', async () => {
    const h = fixture();
    try {
      for (const operation of ['membership', 'otp']) {
        const response = await h.server.inject({ method: 'POST', url: `/v1/internal/topomare-registration/${operation}`,
          headers: { authorization: 'Bearer provisioner', 'idempotency-key': 'browser-registration-readiness-v1' }, payload: { schemaVersion: 0 } });
        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({ error: 'invalid_request' });
      }
      expect(h.membership).not.toHaveBeenCalled();
      expect(h.process).not.toHaveBeenCalled();
    } finally { await h.server.close(); }
  });

  it('returns fresh authoritative memberships only to the provisioner identity', async () => {
    const h = fixture();
    try {
      const denied = await h.server.inject({ method: 'POST', url: '/v1/internal/topomare-registration/membership', payload: { schemaVersion: 1, whatsappNumber: body.whatsappNumber } });
      expect(denied.statusCode).toBe(401);
      expect(h.membership).not.toHaveBeenCalled();
      const allowed = await h.server.inject({ method: 'POST', url: '/v1/internal/topomare-registration/membership', headers: { authorization: 'Bearer provisioner' }, payload: { schemaVersion: 1, whatsappNumber: body.whatsappNumber } });
      expect(allowed.statusCode).toBe(200);
      expect(allowed.headers['cache-control']).toBe('no-store');
      expect(allowed.json()).toMatchObject({ identityId: 'identity', providerNamespace: 'wabp', capturedAt: '2026-09-19T12:00:00.000Z', scopes: [{ scopeId: 'scope' }] });
    } finally { await h.server.close(); }
  });
  it('delivers through the existing sensitive receipt service and returns only a safe acknowledgement', async () => {
    const h = fixture();
    try {
      const result = await h.server.inject({ method: 'POST', url: '/v1/internal/topomare-registration/otp', headers: { authorization: 'Bearer provisioner', 'idempotency-key': body.idempotencyKey }, payload: body });
      expect(result.statusCode).toBe(200);
      expect(result.json()).toEqual({ schemaVersion: 1, deliveryStatus: 'sent', sensitive: true, archiveExcluded: true });
      expect(h.process).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'TOPOMARE_REGISTRATION_OTP', recipient: body.whatsappNumber }), expect.stringMatching(/^registration-[A-Za-z0-9_-]{43}$/u), 4500, 'TOPOMARE_REGISTRATION_OTP');
      expect(result.body).not.toContain(body.code);
    } finally { await h.server.close(); }
  });
  it('hands the immediately preceding membership check to delivery exactly once', async () => {
    const h = fixture();
    try {
      await h.service.membership({ schemaVersion: 1, whatsappNumber: body.whatsappNumber }, principal);
      await h.service.deliver(body, body.idempotencyKey, principal);
      expect(h.membership).toHaveBeenCalledTimes(1);

      await h.service.deliver(body, body.idempotencyKey, principal);
      expect(h.membership).toHaveBeenCalledTimes(2);
    } finally { await h.server.close(); }
  });
  it('starts the provider delivery deadline after a slow membership refresh', async () => {
    const h = fixture();
    try {
      await h.service.deliver(body, body.idempotencyKey, principal);
      expect(h.membership).toHaveBeenCalledTimes(1);
      expect(h.membership.mock.invocationCallOrder[0]).toBeLessThan(h.beginRequestDeadline.mock.invocationCallOrder[0]!);
      expect(h.process).toHaveBeenCalledWith(expect.anything(), expect.any(String), 4500, 'TOPOMARE_REGISTRATION_OTP');
    } finally { await h.server.close(); }
  });
  it('does not reuse an expired membership handoff', async () => {
    let instant = Date.parse('2026-09-19T12:00:00.000Z');
    const h = fixture(undefined, true, () => new Date(instant));
    try {
      await h.service.membership({ schemaVersion: 1, whatsappNumber: body.whatsappNumber }, principal);
      instant += 30_001;
      await h.service.deliver({ ...body, expiresAt: new Date(instant + 300_000).toISOString() }, body.idempotencyKey, principal);
      expect(h.membership).toHaveBeenCalledTimes(2);
    } finally { await h.server.close(); }
  });
  it('rejects expired or changed idempotency requests and membership loss before delivery', async () => {
    const h = fixture([]);
    try {
      await expect(h.service.deliver(body, 'different', principal)).rejects.toMatchObject({ statusCode: 400 });
      await expect(h.service.deliver({ ...body, expiresAt: '2026-09-19T11:59:59.000Z' }, body.idempotencyKey, principal)).rejects.toMatchObject({ statusCode: 400 });
      await expect(h.service.deliver(body, body.idempotencyKey, principal)).rejects.toMatchObject({ statusCode: 403 });
      await expect(h.service.membership({ schemaVersion: 1, whatsappNumber: body.whatsappNumber }, { ...principal, clientId: 'other' })).rejects.toMatchObject({ statusCode: 403 });
      expect(h.process).not.toHaveBeenCalled();
    } finally { await h.server.close(); }
  });
});
