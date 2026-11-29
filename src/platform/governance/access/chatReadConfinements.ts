import type { PrismaClient } from '@prisma/client';
import type { AuditLogger } from '../../audit/auditLog';
import { AccessRestrictionService, type AccessConfinement } from './accessRestrictionService';
import { HostDecisionOwnershipReader } from './hostDecisionOwnership';

export const CHAT_ARCHIVE_READ = 'chat-archive.read' as const;
export const CONFINEMENT_SHADOW_MISMATCH_ACTION = 'access.confinement.shadow-mismatch';

/** Where the chat archive gets the confinements it enforces. */
export interface ChatReadConfinementSource {
  confinementsFor(identityIds: readonly string[]): Promise<AccessConfinement[]>;
}

export type LegacyConfinements = (identityIds: readonly string[]) => Promise<AccessConfinement[]>;

/**
 * Chooses the writer recorded for the binding: host rules (legacy), host rules compared with the
 * plugin's records (shadow), or only the owning plugin's records (plugin). A plugin owner whose
 * records cannot be read fails the read, so access is never wider than the owner decided.
 */
export function createChatReadConfinements(deps: {
  db: PrismaClient;
  whatsAppAccountId: string;
  runtimeBindingId: string;
  legacy: LegacyConfinements;
  ownership?: Pick<HostDecisionOwnershipReader, 'read'> | undefined;
  restrictions?: Pick<AccessRestrictionService, 'confinementsForIdentities'> | undefined;
  audit?: Pick<AuditLogger, 'record'> | undefined;
}): ChatReadConfinementSource {
  const ownership = deps.ownership ?? new HostDecisionOwnershipReader(deps.db, deps.runtimeBindingId, CHAT_ARCHIVE_READ);
  const restrictions = deps.restrictions ?? new AccessRestrictionService(deps.db, deps.whatsAppAccountId, deps.runtimeBindingId);
  const reported = new Set<string>();
  return {
    async confinementsFor(identityIds) {
      const state = await ownership.read();
      if (state.owner === 'plugin') {
        if (!state.pluginId) throw new Error('The chat archive access owner is recorded without a plugin.');
        return restrictions.confinementsForIdentities(CHAT_ARCHIVE_READ, identityIds, state.pluginId);
      }
      const legacy = await deps.legacy(identityIds);
      if (state.owner === 'shadow' && state.pluginId) {
        try {
          const plugin = await restrictions.confinementsForIdentities(CHAT_ARCHIVE_READ, identityIds, state.pluginId);
          const expected = confinementSignature(legacy);
          const actual = confinementSignature(plugin);
          const key = `${[...identityIds].sort().join(',')}|${expected}|${actual}`;
          if (expected !== actual && !reported.has(key)) {
            reported.add(key);
            await deps.audit?.record({
              action: CONFINEMENT_SHADOW_MISMATCH_ACTION,
              targetJson: { decision: CHAT_ARCHIVE_READ, identityIds: [...identityIds].sort() },
              metadataJson: { pluginId: state.pluginId, legacy: JSON.parse(expected), plugin: JSON.parse(actual) }
            });
          }
        } catch {
          // Shadow comparison never changes what the host enforces.
        }
      }
      return legacy;
    }
  };
}

/** A stable description of what a confinement set enforces, for parity checks. */
export function confinementSignature(confinements: readonly AccessConfinement[]): string {
  return JSON.stringify(confinements
    .map((confinement) => ({
      identityId: confinement.identityId,
      scopeId: confinement.scopeId,
      allowedGroupIds: [...confinement.allowedGroupIds].sort()
    }))
    .sort((left, right) => `${left.identityId}|${left.scopeId}|${left.allowedGroupIds.join(',')}`
      .localeCompare(`${right.identityId}|${right.scopeId}|${right.allowedGroupIds.join(',')}`)));
}
