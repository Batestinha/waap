import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import {
  topomareRegistrationLinkOidcConfigFromAppConfig
} from '../src/platform/integrations/topomareRegistrationLink/config';
import {
  TopomareRegistrationLinkService
} from '../src/platform/integrations/topomareRegistrationLink/service';

const ISSUER = 'https://auth.topomare.de/realms/topomare';
const CLIENT_ID = 'topomare-registration-provisioner';
const IDENTITY_ID = 'identity-1';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const SUBJECT = '22222222-2222-4222-8222-222222222222';

describe('Topomare registration federated-link boundary', () => {
  it('resolves only a known contact with the exact current WhatsApp number', async () => {
    const resolveNumber = vi.fn(async () => ({ identityId: IDENTITY_ID, phoneNumber: '351910000001', deliveryChatId: 'contact@lid' }));
    const isKnownContact = vi.fn(async () => true);
    const service = new TopomareRegistrationLinkService({ config: { issuer: ISSUER, audience: 'topomare-api', clientId: CLIENT_ID,
      providerNamespace: 'wabp-production' }, tokenVerifier: {} as never, resolveNumber, isKnownContact });
    const input = { schemaVersion: 1, whatsappNumber: '+351910000001', idempotencyKey: 'resolve-test' };
    await expect(service.resolveWhatsapp(input, { ...principal(), clientId: 'another-client' })).rejects.toMatchObject({ statusCode: 403 });
    expect(resolveNumber).not.toHaveBeenCalled();
    await expect(service.resolveWhatsapp(input, principal())).resolves.toEqual({ schemaVersion: 1, identityId: IDENTITY_ID, whatsappNumber: input.whatsappNumber });
    isKnownContact.mockResolvedValueOnce(false);
    await expect(service.resolveWhatsapp(input, principal())).rejects.toMatchObject({ statusCode: 409 });
    resolveNumber.mockResolvedValueOnce({ identityId: IDENTITY_ID, phoneNumber: '351910000099', deliveryChatId: 'contact@lid' });
    await expect(service.resolveWhatsapp(input, principal())).rejects.toMatchObject({ statusCode: 409 });
  });

  it('stays disabled when Gallery identity configuration exists without registration inputs', () => {
    expect(topomareRegistrationLinkOidcConfigFromAppConfig({
      TOPOMARE_OIDC_ISSUER: ISSUER,
      TOPOMARE_WABP_PROVIDER_NAMESPACE: 'wabp-production',
      TOPOMARE_REGISTRATION_PROVISIONER_OIDC_AUDIENCE: '',
      TOPOMARE_REGISTRATION_PROVISIONER_OIDC_CLIENT_ID: ''
    })).toBeUndefined();
  });

  it('requires and returns the exact dedicated principal tuple', () => {
    expect(topomareRegistrationLinkOidcConfigFromAppConfig({
      TOPOMARE_OIDC_ISSUER: ISSUER,
      TOPOMARE_WABP_PROVIDER_NAMESPACE: 'wabp-production',
      TOPOMARE_REGISTRATION_PROVISIONER_OIDC_AUDIENCE: 'topomare-api',
      TOPOMARE_REGISTRATION_PROVISIONER_OIDC_CLIENT_ID: CLIENT_ID
    })).toEqual({
      issuer: ISSUER,
      providerNamespace: 'wabp-production',
      audience: 'topomare-api',
      clientId: CLIENT_ID
    });
    expect(() => topomareRegistrationLinkOidcConfigFromAppConfig({
      TOPOMARE_OIDC_ISSUER: ISSUER,
      TOPOMARE_WABP_PROVIDER_NAMESPACE: 'wabp-production',
      TOPOMARE_REGISTRATION_PROVISIONER_OIDC_AUDIENCE: 'topomare-api',
      TOPOMARE_REGISTRATION_PROVISIONER_OIDC_CLIENT_ID: ''
    })).toThrow(/supplied together/u);
  });

  it('creates one explicit identity link, audit event, and durable replay receipt', async () => {
    const fixture = serviceFixture();
    await fixture.service.process(request(), 'registration:one:wabp-link', principal());

    expect(fixture.transaction.federatedSubjectLink.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        issuer: ISSUER,
        subject: SUBJECT,
        topomareUserId: USER_ID,
        identityId: IDENTITY_ID
      })
    });
    expect(fixture.transaction.auditLog.create).toHaveBeenCalledTimes(1);
    expect(fixture.transaction.topomareRegistrationLinkReceipt.create).toHaveBeenCalledWith({
      data: {
        idempotencyKey: 'registration:one:wabp-link',
        requestSha256: expect.stringMatching(/^[a-f0-9]{64}$/u)
      }
    });
  });

  it('rejects divergent reuse of a durable idempotency key before touching identity state', async () => {
    const fixture = serviceFixture({ priorReceiptSha256: '0'.repeat(64) });
    await expect(fixture.service.process(
      request(),
      'registration:one:wabp-link',
      principal()
    )).rejects.toMatchObject({
      statusCode: 409,
      publicCode: 'idempotency_conflict'
    });
    expect(fixture.transaction.waIdentity.findUnique).not.toHaveBeenCalled();
  });
});

function request() {
  return {
    schemaVersion: 1 as const,
    idempotencyKey: 'registration:one:wabp-link',
    providerNamespace: 'wabp-production',
    wabpIdentityId: IDENTITY_ID,
    topomareUserId: USER_ID,
    keycloakIssuer: ISSUER,
    keycloakSubject: SUBJECT
  };
}

function principal() {
  return {
    issuer: ISSUER,
    audience: 'topomare-api',
    clientId: CLIENT_ID,
    subject: 'service-account-subject',
    tokenId: 'token-1'
  };
}

function serviceFixture(options: { priorReceiptSha256?: string } = {}) {
  const transaction = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    topomareRegistrationLinkReceipt: {
      findUnique: vi.fn().mockResolvedValue(options.priorReceiptSha256
        ? { requestSha256: options.priorReceiptSha256 }
        : null),
      create: vi.fn().mockResolvedValue({})
    },
    waIdentity: {
      findUnique: vi.fn().mockResolvedValue({ id: IDENTITY_ID })
    },
    federatedSubjectLink: {
      findUnique: vi.fn().mockResolvedValue(null),
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({})
    },
    auditLog: {
      create: vi.fn().mockResolvedValue({})
    }
  };
  const db = {
    $transaction: vi.fn(async (callback: (tx: typeof transaction) => Promise<void>) => {
      await callback(transaction);
    })
  } as unknown as PrismaClient;
  return {
    transaction,
    service: new TopomareRegistrationLinkService({
      config: {
        issuer: ISSUER,
        audience: 'topomare-api',
        clientId: CLIENT_ID,
        providerNamespace: 'wabp-production'
      },
      tokenVerifier: {
        authenticateAuthorizationHeader: vi.fn()
      } as never,
      db
    })
  };
}
