import type { FederatedSubjectLinkReader } from '../src/platform/identity/federatedSubjectLinkRepository';
import { FederatedSubjectLinkService } from '../src/platform/identity/federatedSubjectLinkService';

const issuer = 'https://accounts.topomare.de/realms/topomare';
const topomareUserId = '0198b63a-c716-7ced-a969-7e11f03a9085';
const verifiedAt = new Date('2026-08-16T10:00:00.000Z');

function reader(overrides: Partial<FederatedSubjectLinkReader> = {}): FederatedSubjectLinkReader {
  return {
    findByIdentity: vi.fn(async () => null),
    findActiveBySubject: vi.fn(async () => []),
    ...overrides
  };
}

describe('FederatedSubjectLinkService', () => {
  it('resolves an active subject only from issuer and stable WaIdentity id', async () => {
    const links = reader({
      findByIdentity: vi.fn(async () => ({
        issuer, accountId: topomareUserId,
        subject: 'central-subject-1',
        topomareUserId,
        identityId: 'cm4identity0001',
        verifiedAt,
        revokedAt: null
      }))
    });
    const service = new FederatedSubjectLinkService(links);

    await expect(service.resolveSubjectForIdentity({
      issuer,
      identityId: 'cm4identity0001'
    })).resolves.toEqual({
      issuer, accountId: topomareUserId,
      subject: 'central-subject-1',
      topomareUserId,
      identityId: 'cm4identity0001',
      verifiedAt,
      revokedAt: null
    });
    expect(links.findByIdentity).toHaveBeenCalledWith({
      issuer,
      identityId: 'cm4identity0001'
    });
  });

  it('fails closed for missing and revoked bindings', async () => {
    const missing = new FederatedSubjectLinkService(reader());
    await expect(missing.resolveSubjectForIdentity({
      issuer,
      identityId: 'cm4identity0001'
    })).rejects.toMatchObject({
      reason: 'missing'
    });

    const revoked = new FederatedSubjectLinkService(reader({
      findByIdentity: vi.fn(async () => ({
        issuer, accountId: topomareUserId,
        subject: 'central-subject-1',
        topomareUserId,
        identityId: 'cm4identity0001',
        verifiedAt,
        revokedAt: new Date('2026-08-16T11:00:00.000Z')
      }))
    }));
    await expect(revoked.resolveSubjectForIdentity({
      issuer,
      identityId: 'cm4identity0001'
    })).rejects.toMatchObject({
      reason: 'revoked'
    });
  });

  it('rejects WhatsApp-address fallback fields before repository access', async () => {
    const links = reader();
    const service = new FederatedSubjectLinkService(links);

    await expect(service.resolveSubjectForIdentity({
      issuer,
      identityId: 'cm4identity0001',
      whatsappJid: '351000000000@c.us'
    })).rejects.toThrow();
    expect(links.findByIdentity).not.toHaveBeenCalled();
  });

  it('lists only the repository active links for an exact central subject', async () => {
    const findActiveBySubject = vi.fn(async () => [{
      issuer, accountId: topomareUserId,
      subject: 'central-subject-1',
      topomareUserId,
      identityId: 'cm4identity0001',
      verifiedAt,
      revokedAt: null
    }]);
    const service = new FederatedSubjectLinkService(reader({ findActiveBySubject }));

    await expect(service.listActiveIdentitiesForSubject({
      issuer,
      subject: 'central-subject-1'
    })).resolves.toHaveLength(1);
    expect(findActiveBySubject).toHaveBeenCalledWith({
      issuer,
      subject: 'central-subject-1'
    });
  });
});
