import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { workspaceConnectorCanonicalJson } from '../packages/workspace-connector-contracts/src';
import type { ClientCredentialsTokenProvider } from '../src/platform/identity/clientCredentialsTokenProvider';
import { WorkspaceConnectorClient } from '../.cache/official-plugin-tests/workspace-connector/src/client';

const connection = {
  baseUrl: 'https://workspace.example',
  oidcIssuer: 'https://identity.example/realms/workspace',
  clientId: 'workspace-connector',
  clientSecret: 'a-connector-secret-with-enough-bytes',
  audience: 'workspace-api',
  installationId: 'wabp-primary'
};

describe('WorkspaceConnectorClient', () => {
  it('conforms against a fake non-Topomare Workspace catalog and invocation', async () => {
    const digest = 'a'.repeat(64);
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith('/catalog')) {
        return json({
          protocolVersion: 1,
          workspaceId: 'acme-workspace',
          workspaceLabel: 'Acme documents',
          revision: 4,
          aliases: [{
            namespace: 'documents', capabilityId: 'documents.submit.v1',
            contexts: ['private'], description: 'Submit a document'
          }],
          capabilities: [{
            capabilityId: 'documents.submit.v1', kind: 'interactive',
            maximumPayloadBytes: 8192, mediaMimeTypes: ['application/pdf']
          }],
          digestSha256: digest
        });
      }
      expect(JSON.parse(String(init?.body))).toMatchObject({
        catalogRevision: 4,
        catalogDigestSha256: digest,
        eventId: 'wa-event-1',
        capabilityId: 'documents.submit.v1'
      });
      return json({
        protocolVersion: 1,
        invocationId: 'invocation-1',
        actions: [{ kind: 'complete', text: 'Document request accepted.' }]
      });
    });
    const client = new WorkspaceConnectorClient(connection, {
      tokens: tokens(), fetch: fetchMock as typeof fetch
    });
    const catalog = await client.catalog();
    await expect(client.invoke({
      protocolVersion: 1,
      installationId: connection.installationId,
      catalogRevision: catalog.revision,
      catalogDigestSha256: catalog.digestSha256,
      capabilityId: catalog.aliases[0]!.capabilityId,
      scopeId: 'direct:wabp-primary',
      chatId: 'private-chat',
      surface: 'private',
      locale: 'en',
      eventId: 'wa-event-1',
      messageId: 'wa-event-1',
      idempotencyKey: 'wa-event-1:documents.submit.v1',
      actor: { identityId: 'opaque-actor' },
      arguments: []
    })).resolves.toMatchObject({ invocationId: 'invocation-1' });
  });

  it('claims and acknowledges generic outbound deliveries with the exact installation binding', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), ...(init ? { init } : {}) });
      if (String(url).endsWith('/deliveries?limit=7')) {
        return json({ protocolVersion: 1, deliveries: [] });
      }
      return new Response(null, { status: 204 });
    });
    const client = new WorkspaceConnectorClient(connection, {
      tokens: tokens(),
      fetch: fetchMock as typeof fetch
    });

    await expect(client.claimDeliveries(7)).resolves.toEqual([]);
    await expect(client.acknowledgeDelivery({
      protocolVersion: 1,
      deliveryId: 'delivery-1',
      disposition: 'delivered',
      providerMessageId: 'wa-message-1'
    })).resolves.toBeUndefined();

    expect(requests.map((request) => request.url)).toEqual([
      'https://workspace.example/v1/workspace-connector/v1/deliveries?limit=7',
      'https://workspace.example/v1/workspace-connector/v1/deliveries/ack'
    ]);
    for (const request of requests) {
      expect(request.init?.redirect).toBe('error');
      expect(new Headers(request.init?.headers).get('authorization')).toBe('Bearer service-token');
      expect(new Headers(request.init?.headers).get('x-workspace-connector-installation-id'))
        .toBe('wabp-primary');
    }
  });

  it('uploads media bytes with bounded, schema-validated metadata and no application fields', async () => {
    const body = Buffer.from('workspace-media-proof');
    const sha256 = createHash('sha256').update(body).digest('hex');
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('content-type')).toBe('application/octet-stream');
      const encoded = headers.get('x-workspace-media-metadata');
      expect(encoded).toBeTruthy();
      expect(JSON.parse(Buffer.from(encoded!, 'base64url').toString('utf8'))).toEqual({
        protocolVersion: 1,
        actorIdentityId: 'identity-1',
        chatId: 'scope-chat',
        messageId: 'message-1',
        idempotencyKey: 'whatsapp-media:message-1',
        filename: 'proof.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: body.length,
        sha256
      });
      expect(Buffer.from(init?.body as ArrayBuffer)).toEqual(body);
      return json({
        protocolVersion: 1,
        sessionId: '11111111-1111-4111-8111-111111111111',
        fileId: sha256,
        disposition: 'accepted',
        sessionState: 'accepting',
        actions: [{ kind: 'complete', text: 'Accepted.' }]
      });
    });
    const client = new WorkspaceConnectorClient(connection, {
      tokens: tokens(),
      fetch: fetchMock as typeof fetch
    });

    await expect(client.uploadMedia(
      '11111111-1111-4111-8111-111111111111',
      sha256,
      {
        protocolVersion: 1,
        actorIdentityId: 'identity-1',
        chatId: 'scope-chat',
        messageId: 'message-1',
        idempotencyKey: 'whatsapp-media:message-1',
        filename: 'proof.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: body.length,
        sha256
      },
      body
    )).resolves.toMatchObject({ disposition: 'accepted' });
  });

  it('invalidates a rejected service token once and retries with the refreshed token', async () => {
    const tokenProvider = {
      accessToken: vi.fn()
        .mockResolvedValueOnce('expired-service-token')
        .mockResolvedValueOnce('refreshed-service-token'),
      invalidate: vi.fn()
    };
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const bearer = new Headers(init?.headers).get('authorization');
      if (bearer === 'Bearer expired-service-token') {
        return new Response(null, { status: 401 });
      }
      expect(bearer).toBe('Bearer refreshed-service-token');
      return json({
        protocolVersion: 1,
        workspaceId: 'workspace-recovered',
        workspaceLabel: 'Recovered Workspace',
        revision: 1,
        aliases: [],
        capabilities: [],
        digestSha256: 'b'.repeat(64)
      });
    });
    const client = new WorkspaceConnectorClient(connection, {
      tokens: tokenProvider,
      fetch: fetchMock as typeof fetch
    });

    await expect(client.catalog()).resolves.toMatchObject({ workspaceId: 'workspace-recovered' });
    expect(tokenProvider.invalidate).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fails closed on a remote Workspace outage', async () => {
    const client = new WorkspaceConnectorClient(connection, {
      tokens: tokens(),
      fetch: vi.fn().mockResolvedValue(new Response(null, { status: 503 })) as typeof fetch
    });

    await expect(client.catalog()).rejects.toThrow(/HTTP 503/u);
  });

  it('rejects catalog aliases that do not reference an interactive capability', async () => {
    const client = new WorkspaceConnectorClient(connection, {
      tokens: tokens(),
      fetch: vi.fn().mockResolvedValue(json({
        protocolVersion: 1,
        workspaceId: 'workspace-invalid-alias',
        workspaceLabel: 'Invalid Workspace',
        revision: 1,
        aliases: [{
          namespace: 'calendar',
          capabilityId: 'calendar.projection.v1',
          contexts: ['group'],
          description: 'Invalid projection alias'
        }],
        capabilities: [{
          capabilityId: 'calendar.projection.v1',
          kind: 'projection',
          maximumPayloadBytes: 8_192,
          mediaMimeTypes: []
        }],
        digestSha256: 'c'.repeat(64)
      })) as typeof fetch
    });

    await expect(client.catalog()).rejects.toThrow(/interactive capability/u);
  });

  it('bounds streamed JSON responses even without a content-length header', async () => {
    const client = new WorkspaceConnectorClient(connection, {
      tokens: tokens(),
      fetch: vi.fn().mockResolvedValue(new Response('x'.repeat(2 * 1024 * 1024 + 1))) as typeof fetch
    });

    await expect(client.catalog()).rejects.toThrow(/size limit/u);
  });

  it('replaces the v2 scope directory with its exact generation and digest binding', async () => {
    const payloadSha256 = 'd'.repeat(64);
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://workspace.example/v1/workspace-connector/v2/scope-directory');
      expect(JSON.parse(String(init?.body))).toMatchObject({
        protocolVersion: 2,
        installationId: 'wabp-primary',
        generation: 5,
        payloadSha256
      });
      return json({
        protocolVersion: 2,
        installationId: 'wabp-primary',
        acceptedGeneration: 5,
        payloadSha256,
        appliedAt: '2026-08-26T12:00:00.000Z'
      });
    });
    const client = new WorkspaceConnectorClient(connection, {
      tokens: tokens(), fetch: fetchMock as typeof fetch
    });

    await expect(client.replaceScopeDirectoryV2({
      protocolVersion: 2,
      installationId: 'wabp-primary',
      generation: 5,
      payloadSha256,
      idempotencyKey: 'scope-directory-5',
      scopes: []
    })).resolves.toMatchObject({ acceptedGeneration: 5, payloadSha256 });
  });

  it('rejects v2 media grants that redirect upload authority off the configured origin', async () => {
    const client = new WorkspaceConnectorClient(connection, {
      tokens: tokens(), fetch: vi.fn() as typeof fetch
    });
    const body = Buffer.from('proof');

    expect(() => client.uploadGrantedMediaV2({
      protocolVersion: 2,
      grantId: '11111111-1111-4111-8111-111111111111',
      uploadUrl: 'https://attacker.example/v1/workspace-connector/v2/media-grants/11111111-1111-4111-8111-111111111111',
      bearerToken: 'x'.repeat(43),
      expiresAt: '2099-01-01T00:00:00.000Z',
      filename: 'proof.bin',
      mimeType: 'application/octet-stream',
      sizeBytes: body.length,
      sha256: createHash('sha256').update(body).digest('hex')
    }, body)).toThrow(/untrusted/u);
  });

  it('canonicalizes object keys by stable code-unit order instead of host locale', () => {
    expect(workspaceConnectorCanonicalJson({ 'ä': 2, z: 1, nested: { b: 2, a: 1 } }))
      .toBe('{"nested":{"a":1,"b":2},"z":1,"ä":2}');
  });
});

function tokens(): ClientCredentialsTokenProvider {
  return { accessToken: vi.fn().mockResolvedValue('service-token'), invalidate: vi.fn() };
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
}
