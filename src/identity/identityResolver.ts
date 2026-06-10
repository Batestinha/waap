import type { PrismaClient, WaIdentity } from '@prisma/client';
import { prisma } from '../db/prisma';
import { IdentityRepository } from '../features/ownerManager/identityRepository';
import { actorIdentityWids, type ActorIdentityRef } from './messageActor';

export class IdentityResolver {
  private readonly identities: IdentityRepository;

  constructor(private readonly db: PrismaClient = prisma) {
    this.identities = new IdentityRepository(db);
  }

  async findByWid(wid: string): Promise<WaIdentity | null> {
    return this.identities.findByWid(wid);
  }

  async findWithAliases(wid: string): Promise<(WaIdentity & { aliases: Array<{ wid: string }> }) | null> {
    const identity = await this.findByWid(wid);
    return identity
      ? this.db.waIdentity.findUnique({
          where: { id: identity.id },
          include: { aliases: { select: { wid: true } } }
        })
      : null;
  }

  async aliasesFor(ref: ActorIdentityRef): Promise<string[]> {
    const inputWids = actorIdentityWids(ref);
    const aliases = new Set(inputWids);
    for (const wid of inputWids) {
      const identity = await this.findWithAliases(wid);
      if (!identity) {
        continue;
      }
      aliases.add(identity.wid);
      for (const alias of identity.aliases) {
        aliases.add(alias.wid);
      }
    }
    return [...aliases];
  }

  async matches(left: ActorIdentityRef, right: ActorIdentityRef): Promise<boolean> {
    const [leftAliases, rightAliases] = await Promise.all([
      this.aliasesFor(left),
      this.aliasesFor(right)
    ]);
    const rightSet = new Set(rightAliases);
    return leftAliases.some((wid) => rightSet.has(wid));
  }
}
