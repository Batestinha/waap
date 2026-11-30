import type { PrismaClient } from '@prisma/client';
import { AccessRestrictionService } from './accessRestrictionService';
import { HostDecisionOwnershipReader } from './hostDecisionOwnership';

export const PRIVATE_COMMANDS = 'private-commands' as const;

/** One scope a plugin's private commands may target for an identity, membership or not. */
export interface PrivateCommandReach {
  scopeId: string;
  /** Groups to act through, best first. Empty: any enrolled group of the scope. */
  allowedGroupIds: string[];
}

export interface PrivateCommandReachSource {
  reachFor(identityId: string, pluginId: string): Promise<PrivateCommandReach[]>;
}

/**
 * Reach a plugin recorded for `private-commands` grants that plugin's own commands only. When the
 * binding recorded one plugin for the decision, only that plugin's records count.
 */
export function createPrivateCommandReach(deps: {
  db: PrismaClient;
  whatsAppAccountId: string;
  runtimeBindingId: string;
  ownership?: Pick<HostDecisionOwnershipReader, 'read'> | undefined;
  restrictions?: Pick<AccessRestrictionService, 'confinementsForIdentities'> | undefined;
}): PrivateCommandReachSource {
  const ownership = deps.ownership ?? new HostDecisionOwnershipReader(deps.db, deps.runtimeBindingId, PRIVATE_COMMANDS);
  const restrictions = deps.restrictions ?? new AccessRestrictionService(deps.db, deps.whatsAppAccountId, deps.runtimeBindingId);
  return {
    async reachFor(identityId, pluginId) {
      const recorded = (await ownership.read()).pluginId;
      if (recorded && recorded !== pluginId) return [];
      return (await restrictions.confinementsForIdentities(PRIVATE_COMMANDS, [identityId], pluginId))
        .filter((row) => row.allowedGroupIds.length > 0)
        .map((row) => ({ scopeId: row.scopeId, allowedGroupIds: row.allowedGroupIds }));
    }
  };
}

/** The private command reach source each process builds for one binding. */
export function hostPrivateCommandReach(db: PrismaClient, whatsAppAccountId: string, runtimeBindingId: string): PrivateCommandReachSource {
  return createPrivateCommandReach({ db, whatsAppAccountId, runtimeBindingId });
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
