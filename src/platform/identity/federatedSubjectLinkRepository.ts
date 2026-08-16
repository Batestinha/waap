import type { PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import type {
  FederatedIdentityLookup,
  FederatedSubjectLinkRecord,
  FederatedSubjectLookup
} from './federatedSubjectLink';

export interface FederatedSubjectLinkReader {
  findByIdentity(input: FederatedIdentityLookup): Promise<FederatedSubjectLinkRecord | null>;
  findActiveBySubject(input: FederatedSubjectLookup): Promise<FederatedSubjectLinkRecord[]>;
}

export class FederatedSubjectLinkRepository implements FederatedSubjectLinkReader {
  constructor(private readonly db: PrismaClient = prisma) {}

  async findByIdentity(input: FederatedIdentityLookup): Promise<FederatedSubjectLinkRecord | null> {
    return await this.db.federatedSubjectLink.findUnique({
      where: {
        issuer_identityId: {
          issuer: input.issuer,
          identityId: input.identityId
        }
      }
    });
  }

  async findActiveBySubject(input: FederatedSubjectLookup): Promise<FederatedSubjectLinkRecord[]> {
    return await this.db.federatedSubjectLink.findMany({
      where: {
        issuer: input.issuer,
        subject: input.subject,
        revokedAt: null
      },
      orderBy: { identityId: 'asc' }
    });
  }
}
