import type { PrismaClient } from '@prisma/client';
import { AccessRestrictionService, type AccessConfinement } from './accessRestrictionService';
import { HostDecisionOwnershipReader } from './hostDecisionOwnership';

export const CHAT_ARCHIVE_READ = 'chat-archive.read' as const;

/** Where the chat archive gets the confinements it enforces. */
export interface ChatReadConfinementSource {
  confinementsFor(identityIds: readonly string[]): Promise<AccessConfinement[]>;
}

/**
 * Archive reads are confined by the restrictions plugins recorded for `chat-archive.read`: those of
 * the binding's recorded plugin, otherwise every plugin's. A failed read fails the archive read, so
 * access is never wider than the plugins decided.
 */
export function createChatReadConfinements(deps: {
  db: PrismaClient;
  whatsAppAccountId: string;
  runtimeBindingId: string;
  ownership?: Pick<HostDecisionOwnershipReader, 'read'> | undefined;
  restrictions?: Pick<AccessRestrictionService, 'confinementsForIdentities'> | undefined;
}): ChatReadConfinementSource {
  const ownership = deps.ownership ?? new HostDecisionOwnershipReader(deps.db, deps.runtimeBindingId, CHAT_ARCHIVE_READ);
  const restrictions = deps.restrictions ?? new AccessRestrictionService(deps.db, deps.whatsAppAccountId, deps.runtimeBindingId);
  return {
    async confinementsFor(identityIds) {
      const { pluginId } = await ownership.read();
      return restrictions.confinementsForIdentities(CHAT_ARCHIVE_READ, identityIds, pluginId);
    }
  };
}

/** The confinement source each process builds for chat archive reads on one binding. */
export function hostChatReadConfinements(db: PrismaClient, whatsAppAccountId: string, runtimeBindingId: string): ChatReadConfinementSource {
  return createChatReadConfinements({ db, whatsAppAccountId, runtimeBindingId });
}
