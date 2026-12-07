import { createConnection } from 'node:net';
import { topomareDeploymentIntegration } from '../src/platform/integrations/topomareDeployment/http';
import { describe, expect, it, vi } from 'vitest';
import { parseAppConfigInput } from '../src/platform/config/runtimeConfig';
import {
  TOPOMARE_MFA_RUNTIME_READINESS_HOST,
  TOPOMARE_MFA_RUNTIME_READINESS_PATH
} from '../src/platform/integrations/topomareMfaWhatsapp/releaseReceipt';
import {
  TOPOMARE_MFA_WHATSAPP_PATH,
  TOPOMARE_MFA_WHATSAPP_PURPOSE,
  TOPOMARE_PASSWORD_RECOVERY_WHATSAPP_PATH,
  TOPOMARE_PASSWORD_RECOVERY_WHATSAPP_PURPOSE,
  TopomareMfaWhatsappAuthenticationError,
  TopomareMfaWhatsappHttpError,
  type TopomareMfaWhatsappService
} from '../src/platform/integrations/topomareMfaWhatsapp/service';
import { createServer, defaultRuntimeStatus } from '../src/runtime/accountRuntime/httpServer';

describe('account-runtime Topomare MFA WhatsApp route', () => {
  it('authenticates before malformed JSON can be parsed', async () => {
    const receiver = receiverStub({ authenticated: false });
    const server = mfaServer(receiver.service);

    const response = await server.inject({
      method: 'POST',
      url: TOPOMARE_MFA_WHATSAPP_PATH,
      headers: { 'content-type': 'application/json' },
      payload: '{broken'
    });
    await server.close();

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: 'unauthorized' });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(receiver.process).not.toHaveBeenCalled();
  });

  it('returns exact empty 204 and passes the challenge header unmodified', async () => {
    const receiver = receiverStub();
    const server = mfaServer(receiver.service);
    const payload = requestBody();

    const response = await server.inject({
      method: 'POST',
      url: TOPOMARE_MFA_WHATSAPP_PATH,
      headers: {
        authorization: 'Bearer dedicated-receiver-token',
        'idempotency-key': 'a'.repeat(43),
        'content-type': 'application/json'
      },
      payload
    });
    await server.close();

    expect(response.statusCode).toBe(204);
    expect(response.body).toBe('');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(receiver.process).toHaveBeenCalledWith(
      payload,
      'a'.repeat(43),
      expect.any(Number),
      TOPOMARE_MFA_WHATSAPP_PURPOSE
    );
  });

  it('binds password recovery payloads to the recovery route and idempotency format', async () => {
    const receiver = receiverStub();
    const server = mfaServer(receiver.service);
    const payload = {
      ...requestBody(),
      purpose: TOPOMARE_PASSWORD_RECOVERY_WHATSAPP_PURPOSE,
      locale: 'pt-PT'
    };

    const response = await server.inject({
      method: 'POST',
      url: TOPOMARE_PASSWORD_RECOVERY_WHATSAPP_PATH,
      headers: {
        authorization: 'Bearer dedicated-receiver-token',
        'idempotency-key': `password-recovery-${'a'.repeat(43)}`,
        'content-type': 'application/json'
      },
      payload
    });
    await server.close();

    expect(response.statusCode).toBe(204);
    expect(receiver.process).toHaveBeenCalledWith(
      payload,
      `password-recovery-${'a'.repeat(43)}`,
      expect.any(Number),
      TOPOMARE_PASSWORD_RECOVERY_WHATSAPP_PURPOSE
    );
  });

  it('does not accept the broad runtime admin token for the dedicated route', async () => {
    const receiver = receiverStub({ authenticated: false });
    const server = createServer({
      config: testConfig({ BOT_INTERNAL_ADMIN_TOKEN: 'broad-runtime-admin-token' }),
      deploymentIntegrations: [topomareDeploymentIntegration({ topomareMfaWhatsapp: receiver.service, topomareMfaWhatsappTransportReady: async () => true })]
    });

    const response = await server.inject({
      method: 'POST',
      url: TOPOMARE_MFA_WHATSAPP_PATH,
      headers: {
        'x-wa-bot-admin-token': 'broad-runtime-admin-token',
        'content-type': 'application/json'
      },
      payload: requestBody()
    });
    await server.close();

    expect(response.statusCode).toBe(401);
    expect(receiver.process).not.toHaveBeenCalled();
  });

  it('rejects duplicate wire Authorization fields before readiness or body work', async () => {
    const receiver = receiverStub();
    const server = mfaServer(receiver.service);
    const payload = JSON.stringify(requestBody());
    const origin = await server.listen({ host: '127.0.0.1', port: 0 });
    let response: string;
    try {
      // Injection stringifies header arrays; literal HTTP bytes preserve both
      // fields so this exercises IncomingMessage.rawHeaders as deployed.
      response = await sendRawHttpRequest(Number(new URL(origin).port), [
        `POST ${TOPOMARE_MFA_WHATSAPP_PATH} HTTP/1.1`,
        'Host: 127.0.0.1',
        'Authorization: Bearer dedicated-receiver-token',
        'Authorization: Bearer second-dedicated-receiver-token',
        `Idempotency-Key: ${'a'.repeat(43)}`,
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(payload)}`,
        'Connection: close',
        '',
        payload
      ].join('\r\n'));
    } finally {
      await server.close();
    }

    expect(response).toMatch(/^HTTP\/1\.1 401(?: |\r\n)/u);
    expect(receiver.authenticate).toHaveBeenCalledWith(undefined);
    expect(receiver.releaseReadiness).not.toHaveBeenCalled();
    expect(receiver.process).not.toHaveBeenCalled();
  });

  it('fails delivery closed when the mounted release receipt no longer validates', async () => {
    const receiver = receiverStub({ releaseError: new Error('receipt removed') });
    const server = mfaServer(receiver.service);

    const response = await server.inject({
      method: 'POST',
      url: TOPOMARE_MFA_WHATSAPP_PATH,
      headers: {
        authorization: 'Bearer dedicated-receiver-token',
        'idempotency-key': 'a'.repeat(43),
        'content-type': 'application/json'
      },
      payload: requestBody()
    });
    await server.close();

    expect(response.statusCode).toBe(503);
    expect(receiver.releaseReadiness).toHaveBeenCalledOnce();
    expect(receiver.auditAuthenticatedHttpRejection).toHaveBeenCalledWith(
      'preflight_unavailable',
      4_500
    );
    expect(receiver.process).not.toHaveBeenCalled();
  });

  it('audits malformed JSON only after bearer authentication without recording its body', async () => {
    let releaseAudit!: () => void;
    const auditGate = new Promise<void>((resolve) => { releaseAudit = resolve; });
    const receiver = receiverStub({ auditGate });
    const server = mfaServer(receiver.service);

    let responseSettled = false;
    const responsePromise = server.inject({
      method: 'POST',
      url: TOPOMARE_MFA_WHATSAPP_PATH,
      headers: {
        authorization: 'Bearer dedicated-receiver-token',
        'idempotency-key': 'a'.repeat(43),
        'content-type': 'application/json'
      },
      payload: '{"code":"must-not-be-audited"'
    }).then((response) => {
      responseSettled = true;
      return response;
    });
    await vi.waitFor(() => expect(receiver.auditAuthenticatedHttpRejection).toHaveBeenCalledOnce());
    expect(responseSettled).toBe(false);
    releaseAudit();
    const response = await responsePromise;
    await server.close();

    expect(response.statusCode).toBe(400);
    expect(receiver.auditAuthenticatedHttpRejection).toHaveBeenCalledWith(
      'invalid_request',
      4_500
    );
    expect(JSON.stringify(receiver.auditAuthenticatedHttpRejection.mock.calls))
      .not.toContain('must-not-be-audited');
    expect(receiver.process).not.toHaveBeenCalled();
  });

  it('rejects content type and oversized bodies only after bearer authentication', async () => {
    const receiver = receiverStub();
    const server = mfaServer(receiver.service);

    const wrongType = await server.inject({
      method: 'POST',
      url: TOPOMARE_MFA_WHATSAPP_PATH,
      headers: { authorization: 'Bearer dedicated-receiver-token', 'content-type': 'text/plain' },
      payload: '{}'
    });
    const oversized = await server.inject({
      method: 'POST',
      url: TOPOMARE_MFA_WHATSAPP_PATH,
      headers: {
        authorization: 'Bearer dedicated-receiver-token',
        'idempotency-key': 'a'.repeat(43),
        'content-type': 'application/json'
      },
      payload: JSON.stringify({ payload: 'x'.repeat(1_024) })
    });
    const parserOversized = await server.inject({
      method: 'POST',
      url: TOPOMARE_MFA_WHATSAPP_PATH,
      headers: {
        authorization: 'Bearer dedicated-receiver-token',
        'idempotency-key': 'b'.repeat(43),
        'content-type': 'application/json',
        'content-length': '2'
      },
      payload: JSON.stringify({ payload: 'y'.repeat(1_024) })
    });
    await server.close();

    expect(wrongType.statusCode).toBe(415);
    expect(wrongType.json()).toEqual({ error: 'unsupported_media_type' });
    expect(oversized.statusCode).toBe(413);
    expect(parserOversized.statusCode).toBe(413);
    expect(receiver.authenticate).toHaveBeenCalledTimes(3);
    expect(receiver.auditAuthenticatedHttpRejection.mock.calls).toEqual([
      ['unsupported_media_type', 4_500],
      ['payload_too_large', 4_500],
      ['payload_too_large', 4_500]
    ]);
    expect(receiver.process).not.toHaveBeenCalled();
  });

  it('returns bounded generic rate errors with Retry-After', async () => {
    const receiver = receiverStub({ processError: new TopomareMfaWhatsappHttpError(429, 'rate_limited', 42) });
    const server = mfaServer(receiver.service);

    const response = await server.inject({
      method: 'POST',
      url: TOPOMARE_MFA_WHATSAPP_PATH,
      headers: {
        authorization: 'Bearer dedicated-receiver-token',
        'idempotency-key': 'a'.repeat(43),
        'content-type': 'application/json'
      },
      payload: requestBody()
    });
    await server.close();

    expect(response.statusCode).toBe(429);
    expect(response.json()).toEqual({ error: 'rate_limited' });
    expect(response.headers['retry-after']).toBe('42');
    // The service took the request: the crew relay must not ask another bot.
    expect(response.headers['wabp-crew-retry']).toBeUndefined();
  });

  it('rechecks sender transport authority after authentication and before body processing', async () => {
    const transportReady = vi.fn(async () => true);
    const receiver = receiverStub({ transportDeadlineReady: false });
    const server = createServer({
      config: testConfig(),
      deploymentIntegrations: [topomareDeploymentIntegration({ topomareMfaWhatsapp: receiver.service, topomareMfaWhatsappTransportReady: transportReady })]
    });

    const response = await server.inject({
      method: 'POST',
      url: TOPOMARE_MFA_WHATSAPP_PATH,
      headers: {
        authorization: 'Bearer dedicated-receiver-token',
        'idempotency-key': 'a'.repeat(43),
        'content-type': 'application/json'
      },
      payload: requestBody()
    });
    await server.close();

    expect(response.statusCode).toBe(503);
    // Refused before any delivery claim: the crew relay may ask a standby instead.
    expect(response.headers['wabp-crew-retry']).toBe('unclaimed');
    expect(receiver.authenticate).toHaveBeenCalledOnce();
    expect(receiver.releaseReadiness).toHaveBeenCalledOnce();
    expect(transportReady).not.toHaveBeenCalled();
    expect(receiver.auditAuthenticatedHttpRejection).toHaveBeenCalledWith(
      'service_unavailable',
      4_500
    );
    expect(receiver.process).not.toHaveBeenCalled();
  });

  it('leaves the private route absent when the integration is disabled', async () => {
    const server = createServer({ config: testConfig() });
    const response = await server.inject({ method: 'POST', url: TOPOMARE_MFA_WHATSAPP_PATH });
    await server.close();

    expect(response.statusCode).toBe(404);
  });

  it('serves release-bound readiness only for the exact loopback host and a ready transport', async () => {
    const receiver = receiverStub();
    const config = testConfig();
    const server = createServer({
      config,
      deploymentIntegrations: [topomareDeploymentIntegration({ topomareMfaWhatsapp: receiver.service, topomareMfaWhatsappTransportReady: async () => true })],
      runtimeStatus: () => ({
        ...defaultRuntimeStatus(config),
        whatsappReady: true,
        state: 'ready'
      })
    });

    const response = await server.inject({
      method: 'GET',
      url: TOPOMARE_MFA_RUNTIME_READINESS_PATH,
      headers: { host: TOPOMARE_MFA_RUNTIME_READINESS_HOST }
    });
    const wrongHost = await server.inject({
      method: 'GET',
      url: TOPOMARE_MFA_RUNTIME_READINESS_PATH,
      headers: { host: 'public.example.test' }
    });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(receiver.readiness);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(wrongHost.statusCode).toBe(404);
    expect(receiver.releaseReadiness).toHaveBeenCalledOnce();
  });

  it('fails dedicated readiness closed when only a non-whatsmeow primary is ready', async () => {
    const receiver = receiverStub();
    const server = createServer({
      config: testConfig(),
      deploymentIntegrations: [topomareDeploymentIntegration({ topomareMfaWhatsapp: receiver.service, topomareMfaWhatsappTransportReady: async () => false })],
      runtimeStatus: () => ({
        ...defaultRuntimeStatus(testConfig()),
        whatsappReady: true,
        state: 'ready',
        transport: {
          mode: 'hybrid',
          activeProviderId: 'baileys',
          fallbackActive: false,
          components: [{
            providerId: 'baileys',
            role: 'primary',
            ready: true,
            connected: true,
            state: 'ready'
          }]
        }
      })
    });
    const response = await server.inject({
      method: 'GET',
      url: TOPOMARE_MFA_RUNTIME_READINESS_PATH,
      headers: { host: TOPOMARE_MFA_RUNTIME_READINESS_HOST }
    });
    await server.close();

    expect(response.statusCode).toBe(503);
    expect(receiver.releaseReadiness).not.toHaveBeenCalled();
  });
});

function receiverStub(options: {
  authenticated?: boolean | undefined;
  processError?: Error | undefined;
  releaseError?: Error | undefined;
  transportDeadlineReady?: boolean | undefined;
  auditGate?: Promise<void> | undefined;
} = {}) {
  const authenticate = vi.fn((header: string | string[] | undefined) => {
    if (
      options.authenticated === false
      || header !== 'Bearer dedicated-receiver-token'
    ) {
      throw new TopomareMfaWhatsappAuthenticationError();
    }
  });
  const process = vi.fn(async () => {
    if (options.processError) throw options.processError;
  });
  const readiness = {
    schemaVersion: 1,
    kind: 'topomare-external-runtime-readiness',
    component: 'wabp-mfa-sender',
    releaseReceiptSha256: 'a'.repeat(64),
    artifactSha256: 'b'.repeat(64),
    configurationSha256: 'c'.repeat(64),
    componentEvidenceSha256: 'd'.repeat(64)
  } as const;
  const releaseReadiness = vi.fn(() => {
    if (options.releaseError) throw options.releaseError;
    return readiness;
  });
  const beginRequestDeadline = vi.fn(() => 4_500);
  const transportReadyBeforeDeadline = vi.fn(async (check: () => Promise<boolean>) => (
    options.transportDeadlineReady === false ? false : check()
  ));
  const auditAuthenticatedHttpRejection = vi.fn(async () => {
    await options.auditGate;
  });
  return {
    service: {
      authenticate,
      process,
      releaseReadiness,
      beginRequestDeadline,
      transportReadyBeforeDeadline,
      auditAuthenticatedHttpRejection
    } as unknown as TopomareMfaWhatsappService,
    authenticate,
    process,
    releaseReadiness,
    auditAuthenticatedHttpRejection,
    readiness
  };
}

function requestBody() {
  return {
    schemaVersion: 2,
    purpose: 'TOPOMARE_LOGIN_OTP',
    locale: 'en',
    recipient: '+351900000001',
    code: '01234567',
    expiresInSeconds: 300
  };
}

function sendRawHttpRequest(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const response: Buffer[] = [];
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.on('data', (chunk: Buffer) => response.push(chunk));
    socket.once('error', reject);
    socket.once('end', () => resolve(Buffer.concat(response).toString('utf8')));
    socket.once('connect', () => socket.end(request, 'utf8'));
  });
}

function mfaServer(service: TopomareMfaWhatsappService) {
  return createServer({
    config: testConfig(),
    deploymentIntegrations: [topomareDeploymentIntegration({ topomareMfaWhatsapp: service, topomareMfaWhatsappTransportReady: async () => true })]
  });
}

function testConfig(overrides: Record<string, unknown> = {}) {
  return parseAppConfigInput({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    WHATSAPP_SESSION_ID: 'test-session',
    RUNTIME_BINDING_ID: 'test-runtime',
    WHATSAPP_ACCOUNT_ID: 'test-account',
    SECRET_ENCRYPTION_KEY: 'test-secret-key-material',
    LOG_LEVEL: 'silent',
    ...overrides
  });
}
