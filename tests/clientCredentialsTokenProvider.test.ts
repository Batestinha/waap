import { describe, expect, it, vi } from 'vitest';
import { OidcClientCredentialsTokenProvider } from '../src/platform/identity/clientCredentialsTokenProvider';

const ISSUER = 'https://id.topomare.de/realms/topomare';

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

describe('OidcClientCredentialsTokenProvider', () => {
  it('uses only the issuer token endpoint and caches a valid bearer token', async () => {
    let now = 1_000;
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response({
      access_token: 'signed-service-token',
      token_type: 'Bearer',
      expires_in: 300
    }));
    const provider = new OidcClientCredentialsTokenProvider({
      issuer: ISSUER,
      clientId: 'topomare-wabp-gallery-service',
      clientSecret: 'a'.repeat(32),
      fetch: fetchMock,
      now: () => now
    });

    await expect(provider.accessToken()).resolves.toBe('signed-service-token');
    now += 1_000;
    await expect(provider.accessToken()).resolves.toBe('signed-service-token');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${ISSUER}/protocol/openid-connect/token`);
    expect(init?.method).toBe('POST');
    expect(String(init?.body)).toContain('grant_type=client_credentials');
    expect(String(init?.body)).toContain('client_id=topomare-wabp-gallery-service');
  });

  it('deduplicates concurrent token requests and supports explicit invalidation', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => response({
      access_token: 'token-one',
      token_type: 'bearer',
      expires_in: 300
    }));
    const provider = new OidcClientCredentialsTokenProvider({
      issuer: ISSUER,
      clientId: 'topomare-wabp-gallery-service',
      clientSecret: 'b'.repeat(32),
      fetch: fetchMock
    });

    await expect(Promise.all([provider.accessToken(), provider.accessToken()]))
      .resolves.toEqual(['token-one', 'token-one']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    provider.invalidate();
    await provider.accessToken();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects noncanonical issuers, weak secrets, and malformed token responses', async () => {
    expect(() => new OidcClientCredentialsTokenProvider({
      issuer: 'http://id.topomare.de/realms/topomare',
      clientId: 'topomare-wabp-gallery-service',
      clientSecret: 'c'.repeat(32)
    })).toThrow(/canonical HTTPS/u);
    expect(() => new OidcClientCredentialsTokenProvider({
      issuer: ISSUER,
      clientId: 'topomare-wabp-gallery-service',
      clientSecret: 'short'
    })).toThrow(/secret/u);

    const provider = new OidcClientCredentialsTokenProvider({
      issuer: ISSUER,
      clientId: 'topomare-wabp-gallery-service',
      clientSecret: 'd'.repeat(32),
      fetch: vi.fn<typeof fetch>().mockResolvedValue(response({
        access_token: 'token',
        token_type: 'MAC',
        expires_in: 300
      }))
    });
    await expect(provider.accessToken()).rejects.toThrow(/invalid contract/u);
  });

  it('does not expose the client secret or response body in failures', async () => {
    const secret = 'secret-value-that-must-never-escape';
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      JSON.stringify({ error: secret }),
      { status: 401 }
    ));
    const provider = new OidcClientCredentialsTokenProvider({
      issuer: ISSUER,
      clientId: 'topomare-wabp-gallery-service',
      clientSecret: secret,
      fetch: fetchMock
    });

    let message = '';
    try {
      await provider.accessToken();
    } catch (error) {
      message = String(error);
    }
    expect(message).not.toContain(secret);
    expect(message).not.toContain('error');
    expect(message).toContain('HTTP 401');
  });
});
