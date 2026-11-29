import type { PrismaClient } from '@prisma/client';
import type { AuditLogger } from '../../audit/auditLog';
import type { AccessConfinement } from '../access/accessRestrictionService';
import { createChatReadConfinements, type ChatReadConfinementSource } from '../access/chatReadConfinements';
import { createPrivateCommandReach, type LegacyPrivateCommandReach, type PrivateCommandReachSource } from '../access/privateCommandReach';
import { MemberStandingService } from './memberStandingService';

/**
 * Host rules for chat archive reads while the host still owns them: a suspended identity keeps the
 * groups it belonged to when the suspension started, an expelled identity keeps nothing of the scope.
 * Retired once the archive access owner is a plugin on every binding.
 */
export function legacyStandingConfinements(
  standings: Pick<MemberStandingService, 'activeStandingsForIdentities' | 'scopeTreeIds'>
): (identityIds: readonly string[]) => Promise<AccessConfinement[]> {
  return async (identityIds) => {
    const rows = await standings.activeStandingsForIdentities(identityIds);
    const confinements: AccessConfinement[] = [];
    for (const row of rows) {
      confinements.push({
        scopeId: row.scopeId,
        scopeIds: await standings.scopeTreeIds(row.scopeId),
        identityId: row.identityId,
        allowedGroupIds: row.standing === 'suspended' ? [...row.retainedGroupIds] : [],
        pluginId: row.pluginId,
        ref: row.caseRef
      });
    }
    return confinements;
  };
}

/** The confinement source each process builds for chat archive reads on one binding. */
export function hostChatReadConfinements(
  db: PrismaClient,
  whatsAppAccountId: string,
  runtimeBindingId: string,
  audit?: Pick<AuditLogger, 'record'> | undefined
): ChatReadConfinementSource {
  return createChatReadConfinements({
    db, whatsAppAccountId, runtimeBindingId,
    legacy: legacyStandingConfinements(new MemberStandingService(db, whatsAppAccountId, runtimeBindingId)),
    ...(audit ? { audit } : {})
  });
}

/** The plugin whose `/register` the host let suspended members use before plugins recorded reach. */
const LEGACY_REGISTRATION_PLUGIN_ID = 'official.integration-manager';

/**
 * Host rule while the host still owns private command reach: a suspended identity keeps
 * registration in the suspended scope. Retired with the standing store.
 */
export function legacyRegistrationReach(
  standings: Pick<MemberStandingService, 'activeStandingsForIdentities'>
): LegacyPrivateCommandReach {
  return async (identityId, pluginId) => {
    if (pluginId !== LEGACY_REGISTRATION_PLUGIN_ID) return [];
    const rows = await standings.activeStandingsForIdentities([identityId]);
    return rows.filter((row) => row.standing === 'suspended').map((row) => ({ scopeId: row.scopeId, allowedGroupIds: [] }));
  };
}

/** Plugins released before Core API 0.3.38 cannot mark their registration command; the host knew it. */
export function legacyAcceptsGrantedReach(pluginId: string, namespace: string): boolean {
  return pluginId === LEGACY_REGISTRATION_PLUGIN_ID && namespace === 'register';
}

/** The private command reach source each process builds for one binding. */
export function hostPrivateCommandReach(
  db: PrismaClient,
  whatsAppAccountId: string,
  runtimeBindingId: string,
  audit?: Pick<AuditLogger, 'record'> | undefined
): PrivateCommandReachSource {
  return createPrivateCommandReach({
    db, whatsAppAccountId, runtimeBindingId,
    legacy: legacyRegistrationReach(new MemberStandingService(db, whatsAppAccountId, runtimeBindingId)),
    ...(audit ? { audit } : {})
  });
}
