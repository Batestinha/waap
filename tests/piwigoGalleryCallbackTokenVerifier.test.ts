import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID,
  TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE,
  piwigoGalleryCallbackOidcConfigFromAppConfig,
  type PiwigoGalleryCallbackOidcConfig
} from '../src/platform/integrations/piwigoGalleryCallback/config';
import {
  PiwigoGalleryCallbackAuthenticationError,
  PiwigoGalleryCallbackTokenVerifier
} from '../src/platform/integrations/piwigoGalleryCallback/tokenVerifier';

const ISSUER = 'https://id.topomare.de/realms/topomare';
const JWKS_URI = `${ISSUER}/protocol/openid-connect/certs`;
const NOW_MS = Date.parse('2026-08-17T16:00:00.000Z');
const SUBJECT = '018f62d4-a835-7cc1-89b0-84d75c7a2b41';
const KID = 'topomare-signing-key-1';

describe('Piwigo Gallery callback service token verifier', () => {
  it('requires the exact central audience and Piwigo client-id environment tuple', () => {
    expect(piwigoGalleryCallbackOidcConfigFromAppConfig({
      TOPOMARE_OIDC_ISSUER: ISSUER,
      TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE,
      TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID
    })).toEqual({
      issuer: ISSUER,
      audience: TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE,
      clientId: TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID
    });
    expect(() => piwigoGalleryCallbackOidcConfigFromAppConfig({
      TOPOMARE_OIDC_ISSUER: ISSUER,
      TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE: 'topomare-api',
      TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID
    })).toThrow('TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE');
    expect(() => piwigoGalleryCallbackOidcConfigFromAppConfig({
      TOPOMARE_OIDC_ISSUER: ISSUER,
      TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE,
      TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID: ''
    })).toThrow('incomplete');
  });

  it('accepts only the dedicated signed client principal and records its real subject', async () => {
    const fixture = verifierFixture();
    const token = fixture.token();

    await expect(fixture.verifier.authenticateAuthorizationHeader(`Bearer ${token}`)).resolves.toEqual({
      issuer: ISSUER,
      audience: TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE,
      clientId: TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID,
      subject: SUBJECT,
      tokenId: 'callback-token-1'
    });
    expect(fixture.fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['authorized-party claim', { client_id: undefined }],
    ['client-id claim', { azp: undefined }]
  ])('accepts the dedicated principal from the sole %s', async (_label, claims) => {
    const fixture = verifierFixture();
    await expect(fixture.verifier.authenticateAuthorizationHeader(
      `Bearer ${fixture.token({ claims })}`
    )).resolves.toMatchObject({
      clientId: TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID,
      subject: SUBJECT
    });
  });

  it('rejects a token without an authorized client claim', async () => {
    const fixture = verifierFixture();
    await expect(fixture.verifier.authenticateAuthorizationHeader(
      `Bearer ${fixture.token({ claims: { azp: undefined, client_id: undefined } })}`
    )).rejects.toBeInstanceOf(PiwigoGalleryCallbackAuthenticationError);
  });

  it.each([
    ['algorithm', { header: { alg: 'HS256' } }],
    ['issuer', { claims: { iss: 'https://id.topomare.de/realms/other' } }],
    ['sole audience', { claims: { aud: [TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE, 'topomare-api'] } }],
    ['authorized party', { claims: { azp: 'topomare-wabp-gallery-service' } }],
    ['client id', { claims: { client_id: 'topomare-wabp-gallery-service' } }],
    ['subject', { claims: { sub: 'service-account-topomare-piwigo-gallery-callback' } }]
  ])('rejects a token with the wrong %s', async (_label, overrides) => {
    const fixture = verifierFixture();
    await expect(
      fixture.verifier.authenticateAuthorizationHeader(`Bearer ${fixture.token(overrides)}`)
    ).rejects.toBeInstanceOf(PiwigoGalleryCallbackAuthenticationError);
  });

  it.each([
    ['expired', { exp: Math.floor(NOW_MS / 1_000) - 31, iat: Math.floor(NOW_MS / 1_000) - 331 }],
    ['not active', { nbf: Math.floor(NOW_MS / 1_000) + 31 }],
    ['issued in the future', { iat: Math.floor(NOW_MS / 1_000) + 31, exp: Math.floor(NOW_MS / 1_000) + 331 }],
    ['overlong', { iat: Math.floor(NOW_MS / 1_000), exp: Math.floor(NOW_MS / 1_000) + 901 }]
  ])('rejects %s token timing', async (_label, timing) => {
    const fixture = verifierFixture();
    await expect(fixture.verifier.authenticateAuthorizationHeader(
      `Bearer ${fixture.token({ claims: timing })}`
    )).rejects.toBeInstanceOf(PiwigoGalleryCallbackAuthenticationError);
  });

  it('rejects ambiguous JWKS entries for the selected kid', async () => {
    const fixture = verifierFixture({ duplicateKey: true });
    await expect(fixture.verifier.authenticateAuthorizationHeader(
      `Bearer ${fixture.token()}`
    )).rejects.toBeInstanceOf(PiwigoGalleryCallbackAuthenticationError);
  });

  it('rejects malformed, multiple, and oversized bearer headers before metadata work', async () => {
    const fixture = verifierFixture();
    await expect(fixture.verifier.authenticateAuthorizationHeader(undefined))
      .rejects.toBeInstanceOf(PiwigoGalleryCallbackAuthenticationError);
    await expect(fixture.verifier.authenticateAuthorizationHeader(['Bearer one', 'Bearer two']))
      .rejects.toBeInstanceOf(PiwigoGalleryCallbackAuthenticationError);
    await expect(fixture.verifier.authenticateAuthorizationHeader(`Bearer ${'a'.repeat(16_385)}`))
      .rejects.toBeInstanceOf(PiwigoGalleryCallbackAuthenticationError);
    expect(fixture.fetchMock).not.toHaveBeenCalled();
  });
});

function verifierFixture(options: { duplicateKey?: boolean } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2_048 });
  const exported = publicKey.export({ format: 'jwk' });
  const jwk = {
    kty: 'RSA',
    alg: 'RS256',
    use: 'sig',
    kid: KID,
    n: exported.n,
    e: exported.e
  };
  const keys = options.duplicateKey ? [jwk, { ...jwk }] : [jwk];
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return jsonResponse({ issuer: ISSUER, jwks_uri: JWKS_URI });
    }
    if (url === JWKS_URI) return jsonResponse({ keys });
    return new Response('{}', { status: 404 });
  });
  const config: PiwigoGalleryCallbackOidcConfig = {
    issuer: ISSUER,
    audience: TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE,
    clientId: TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID
  };
  const verifier = new PiwigoGalleryCallbackTokenVerifier(config, {
    fetch: fetchMock as typeof fetch,
    now: () => NOW_MS
  });
  return {
    verifier,
    fetchMock,
    token: (overrides: {
      header?: Record<string, unknown>;
      claims?: Record<string, unknown>;
    } = {}) => {
      const nowSeconds = Math.floor(NOW_MS / 1_000);
      const header = {
        alg: 'RS256',
        typ: 'JWT',
        kid: KID,
        ...overrides.header
      };
      const claims = {
        iss: ISSUER,
        aud: TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE,
        sub: SUBJECT,
        typ: 'Bearer',
        azp: TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID,
        client_id: TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID,
        iat: nowSeconds - 10,
        exp: nowSeconds + 290,
        jti: 'callback-token-1',
        ...overrides.claims
      };
      const encodedHeader = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
      const encodedClaims = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
      const signingInput = `${encodedHeader}.${encodedClaims}`;
      const signature = sign('RSA-SHA256', Buffer.from(signingInput, 'ascii'), privateKey).toString('base64url');
      return `${signingInput}.${signature}`;
    }
  };
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
}
