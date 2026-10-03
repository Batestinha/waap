import type { PrismaClient } from '@prisma/client';
import { FederatedSubjectLinkRepository } from '../src/platform/identity/federatedSubjectLinkRepository';

describe('FederatedSubjectLinkRepository', () => {
  it('queries an identity only by issuer and stable identity id', async () => {
    const findUnique = vi.fn(async () => null);
    const db = {
      federatedSubjectLink: { findUnique }
    } as unknown as PrismaClient;
    const repository = new FederatedSubjectLinkRepository(db);

    await repository.findByIdentity({
      issuer: 'https://accounts.topomare.de/realms/topomare',
      identityId: 'cm4identity0001'
    });

    expect(findUnique).toHaveBeenCalledWith({
      where: {
        issuer_identityId: {
          issuer: 'https://accounts.topomare.de/realms/topomare',
          identityId: 'cm4identity0001'
        }
      }
    });
  });

  it('filters subject lookup to active links and stable ordering', async () => {
    const findMany = vi.fn(async () => []);
    const db = {
      federatedSubjectLink: { findMany }
    } as unknown as PrismaClient;
    const repository = new FederatedSubjectLinkRepository(db);

    await repository.findActiveBySubject({
      issuer: 'https://accounts.topomare.de/realms/topomare',
      subject: 'central-subject-1'
    });

    expect(findMany).toHaveBeenCalledWith({
      where: {
        issuer: 'https://accounts.topomare.de/realms/topomare',
        subject: 'central-subject-1',
        revokedAt: null
      },
      orderBy: { identityId: 'asc' }
    });
  });
});
