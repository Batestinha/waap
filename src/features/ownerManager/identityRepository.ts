import type { PrismaClient, WaIdentity } from '@prisma/client';
import { prisma } from '../../db/prisma';

export class IdentityRepository {
  constructor(private readonly db: PrismaClient = prisma) {}

  async ensureIdentity(wid: string, displayName?: string): Promise<WaIdentity> {
    return this.db.waIdentity.upsert({
      where: { wid },
      create: {
        wid,
        displayName: displayName ?? null,
        firstSeenAt: new Date(),
        lastSeenAt: new Date()
      },
      update: {
        ...(displayName ? { displayName } : {}),
        lastSeenAt: new Date()
      }
    });
  }
}
