import type { PrismaClient } from '@prisma/client';
import type { AuditLogger } from '../../audit/auditLog';
import { AccessRestrictionService } from './accessRestrictionService';
import { HostDecisionOwnershipReader } from './hostDecisionOwnership';

export const PRIVATE_COMMANDS = 'private-commands' as const;
export const REACH_SHADOW_MISMATCH_ACTION = 'access.reach.shadow-mismatch';

/** One scope a plugin's private commands may target for an identity, membership or not. */
export interface PrivateCommandReach {
  scopeId: string;
  /** Groups to act through, best first. Empty: any enrolled group of the scope. */
  allowedGroupIds: string[];
}

export interface PrivateCommandReachSource {
  reachFor(identityId: string, pluginId: string): Promise<PrivateCommandReach[]>;
}

export type LegacyPrivateCommandReach = (identityId: string, pluginId: string) => Promise<PrivateCommandReach[]>;

/**
 * Chooses the writer recorded for the binding, as for archive reads: host rules (legacy), host
 * rules compared with the owning plugin's records (shadow), or only the owning plugin's records.
 * A plugin's records grant reach to that plugin's own commands only.
 */
export function createPrivateCommandReach(deps: {
  db: PrismaClient;
  whatsAppAccountId: string;
  runtimeBindingId: string;
  legacy: LegacyPrivateCommandReach;
  ownership?: Pick<HostDecisionOwnershipReader, 'read'> | undefined;
  restrictions?: Pick<AccessRestrictionService, 'confinementsForIdentities'> | undefined;
  audit?: Pick<AuditLogger, 'record'> | undefined;
}): PrivateCommandReachSource {
  const ownership = deps.ownership ?? new HostDecisionOwnershipReader(deps.db, deps.runtimeBindingId, PRIVATE_COMMANDS);
  const restrictions = deps.restrictions ?? new AccessRestrictionService(deps.db, deps.whatsAppAccountId, deps.runtimeBindingId);
  const reported = new Set<string>();
  const recorded = async (identityId: string, pluginId: string): Promise<PrivateCommandReach[]> =>
    (await restrictions.confinementsForIdentities(PRIVATE_COMMANDS, [identityId], pluginId))
      .filter((row) => row.allowedGroupIds.length > 0)
      .map((row) => ({ scopeId: row.scopeId, allowedGroupIds: row.allowedGroupIds }));
  return {
    async reachFor(identityId, pluginId) {
      const state = await ownership.read();
      if (state.owner === 'plugin') {
        if (!state.pluginId) throw new Error('The private command reach owner is recorded without a plugin.');
        return state.pluginId === pluginId ? recorded(identityId, pluginId) : [];
      }
      const legacy = await deps.legacy(identityId, pluginId);
      if (state.owner === 'shadow' && state.pluginId === pluginId) {
        try {
          const expected = reachSignature(legacy);
          const actual = reachSignature(await recorded(identityId, pluginId));
          const key = `${identityId}|${expected}|${actual}`;
          if (expected !== actual && !reported.has(key)) {
            reported.add(key);
            await deps.audit?.record({
              action: REACH_SHADOW_MISMATCH_ACTION,
              targetJson: { decision: PRIVATE_COMMANDS, identityIds: [identityId] },
              metadataJson: { pluginId, legacy: JSON.parse(expected), plugin: JSON.parse(actual) }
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

/** Reach is compared by scope: the legacy rule names no group, the plugin names the member's groups. */
export function reachSignature(reach: readonly PrivateCommandReach[]): string {
  return JSON.stringify([...new Set(reach.map((row) => row.scopeId))].sort());
}

/** Does a private message from an identity the bot would otherwise ignore reach a command? */
export async function privateCommandAllowed(input: {
  body: string;
  identityId: string;
  commands: ReadonlyArray<{ namespace: string; metadata: { pluginId?: string | undefined; privateManagedTarget?: { acceptsGrantedReach?: boolean | undefined } | undefined } }>;
  reach: PrivateCommandReachSource;
  acceptsGrantedReach?: ((pluginId: string, namespace: string) => boolean) | undefined;
  archiveReach?: (() => Promise<boolean>) | undefined;
}): Promise<boolean> {
  const match = /^\/([a-z0-9][a-z0-9-]*)(?:\s|$)/u.exec(input.body.trim().toLowerCase());
  if (!match) return false;
  const namespace = match[1]!;
  if (namespace === 'chatarchive') return Boolean(await input.archiveReach?.());
  const pluginIds = [...new Set(input.commands
    .filter((command) => command.namespace === namespace && command.metadata.pluginId
      && (command.metadata.privateManagedTarget?.acceptsGrantedReach === true
        || input.acceptsGrantedReach?.(command.metadata.pluginId, namespace) === true))
    .map((command) => command.metadata.pluginId!))];
  for (const pluginId of pluginIds) {
    if ((await input.reach.reachFor(input.identityId, pluginId)).length > 0) return true;
  }
  return false;
}
