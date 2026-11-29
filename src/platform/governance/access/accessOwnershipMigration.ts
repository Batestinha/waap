import type { PrismaClient } from '@prisma/client';
import { AccessRestrictionService, type AccessConfinement } from './accessRestrictionService';
import { CHAT_ARCHIVE_READ, confinementSignature, CONFINEMENT_SHADOW_MISMATCH_ACTION } from './chatReadConfinements';
import { HOST_DECISION_OWNERS, HOST_DECISIONS, type HostDecision, type HostDecisionOwner } from './hostDecisionOwnership';
import { PRIVATE_COMMANDS, REACH_SHADOW_MISMATCH_ACTION, reachSignature, type PrivateCommandReach } from './privateCommandReach';
import { legacyRegistrationReach, legacyStandingConfinements } from '../standing/legacyStandingConfinements';
import { MemberStandingService } from '../standing/memberStandingService';

/**
 * Historical adapter: moves a host access decision (chat archive reads, private command reach)
 * from host standing rules to the plugin that records access restrictions. Every step writes a
 * receipt and takes effect on restart.
 */
export interface AccessOwnershipPlan {
  decision: HostDecision;
  runtimeBindingId: string;
  pluginId: string;
  owner: HostDecisionOwner;
  ownerPluginId?: string | undefined;
  legacy: AccessConfinementView[];
  plugin: AccessConfinementView[];
  mismatchedIdentityIds: string[];
  equal: boolean;
}

export interface AccessConfinementView {
  identityId: string;
  scopeId: string;
  allowedGroupIds: string[];
  ref: string;
}

async function bindingAccount(db: PrismaClient, runtimeBindingId: string): Promise<string> {
  const binding = await db.runtimeBinding.findUnique({ where: { id: runtimeBindingId }, select: { whatsAppAccountId: true } });
  if (!binding) throw new Error(`Unknown runtime binding: ${runtimeBindingId}`);
  return binding.whatsAppAccountId;
}

export function requireDecision(value: string | undefined): HostDecision {
  const decision = value ?? CHAT_ARCHIVE_READ;
  const known = HOST_DECISIONS.find((candidate) => candidate === decision);
  if (!known) throw new Error(`Unknown host decision: ${decision}`);
  return known;
}

async function currentOwner(db: PrismaClient, runtimeBindingId: string, decision: HostDecision) {
  const row = await db.hostDecisionOwnership.findUnique({
    where: { runtimeBindingId_decision: { runtimeBindingId, decision } }
  });
  const owner = HOST_DECISION_OWNERS.find((candidate) => candidate === row?.owner) ?? 'legacy';
  return { owner, pluginId: row?.pluginId ?? undefined, row };
}

function view(confinements: readonly AccessConfinement[]): AccessConfinementView[] {
  return confinements.map((confinement) => ({
    identityId: confinement.identityId,
    scopeId: confinement.scopeId,
    allowedGroupIds: [...confinement.allowedGroupIds].sort(),
    ref: confinement.ref
  })).sort((left, right) => left.identityId.localeCompare(right.identityId) || left.scopeId.localeCompare(right.scopeId));
}

function reachView(identityId: string, reach: readonly PrivateCommandReach[]): AccessConfinementView[] {
  return reach.map((row) => ({ identityId, scopeId: row.scopeId, allowedGroupIds: [...row.allowedGroupIds].sort(), ref: '' }));
}

export async function planAccessOwnership(db: PrismaClient, runtimeBindingId: string, pluginId: string, decision: HostDecision = CHAT_ARCHIVE_READ): Promise<AccessOwnershipPlan> {
  const accountId = await bindingAccount(db, runtimeBindingId);
  const [standingIdentities, restrictionIdentities] = await Promise.all([
    db.memberStanding.findMany({ where: { runtimeBindingId, active: true }, select: { identityId: true }, distinct: ['identityId'] }),
    db.accessRestriction.findMany({ where: { runtimeBindingId, pluginId, capability: decision, active: true }, select: { identityId: true }, distinct: ['identityId'] })
  ]);
  const identityIds = [...new Set([...standingIdentities, ...restrictionIdentities].map((row) => row.identityId))].sort();
  const standings = new MemberStandingService(db, accountId, runtimeBindingId);
  const restrictions = new AccessRestrictionService(db, accountId, runtimeBindingId);
  const legacy: AccessConfinementView[] = [];
  const plugin: AccessConfinementView[] = [];
  const mismatchedIdentityIds: string[] = [];
  for (const identityId of identityIds) {
    if (decision === PRIVATE_COMMANDS) {
      const expected = await legacyRegistrationReach(standings)(identityId, pluginId);
      const actual = (await restrictions.confinementsForIdentities(PRIVATE_COMMANDS, [identityId], pluginId))
        .filter((row) => row.allowedGroupIds.length > 0).map((row) => ({ scopeId: row.scopeId, allowedGroupIds: row.allowedGroupIds }));
      legacy.push(...reachView(identityId, expected));
      plugin.push(...reachView(identityId, actual));
      if (reachSignature(expected) !== reachSignature(actual)) mismatchedIdentityIds.push(identityId);
      continue;
    }
    const expected = await legacyStandingConfinements(standings)([identityId]);
    const actual = await restrictions.confinementsForIdentities(CHAT_ARCHIVE_READ, [identityId], pluginId);
    legacy.push(...view(expected));
    plugin.push(...view(actual));
    if (confinementSignature(expected) !== confinementSignature(actual)) mismatchedIdentityIds.push(identityId);
  }
  const { owner, pluginId: ownerPluginId } = await currentOwner(db, runtimeBindingId, decision);
  return {
    decision, runtimeBindingId, pluginId, owner, ...(ownerPluginId ? { ownerPluginId } : {}),
    legacy, plugin, mismatchedIdentityIds, equal: mismatchedIdentityIds.length === 0
  };
}

async function writeOwner(db: PrismaClient, input: {
  decision: HostDecision; runtimeBindingId: string; owner: HostDecisionOwner; pluginId?: string | undefined; revision?: number | undefined; receipt: Record<string, unknown>;
}) {
  const data = {
    owner: input.owner,
    pluginId: input.pluginId ?? null,
    revision: input.revision ?? null,
    receiptJson: input.receipt as never
  };
  await db.hostDecisionOwnership.upsert({
    where: { runtimeBindingId_decision: { runtimeBindingId: input.runtimeBindingId, decision: input.decision } },
    create: { runtimeBindingId: input.runtimeBindingId, decision: input.decision, ...data },
    update: data
  });
  return input;
}

export async function enterAccessShadow(db: PrismaClient, input: { runtimeBindingId: string; pluginId: string; revision?: number | undefined; decision?: HostDecision | undefined }) {
  const decision = input.decision ?? CHAT_ARCHIVE_READ;
  const plan = await planAccessOwnership(db, input.runtimeBindingId, input.pluginId, decision);
  return writeOwner(db, {
    decision, runtimeBindingId: input.runtimeBindingId, owner: 'shadow', pluginId: input.pluginId, revision: input.revision,
    receipt: { step: 'shadow', at: new Date().toISOString(), previousOwner: plan.owner, legacyCount: plan.legacy.length,
      pluginCount: plan.plugin.length, mismatchedIdentityIds: plan.mismatchedIdentityIds }
  });
}

export async function accessShadowSummary(db: PrismaClient, runtimeBindingId: string, since?: Date, decision: HostDecision = CHAT_ARCHIVE_READ) {
  const { owner, pluginId, row } = await currentOwner(db, runtimeBindingId, decision);
  const from = since ?? row?.updatedAt ?? new Date(0);
  const mismatches = await db.auditLog.findMany({
    where: { action: decision === PRIVATE_COMMANDS ? REACH_SHADOW_MISMATCH_ACTION : CONFINEMENT_SHADOW_MISMATCH_ACTION, createdAt: { gte: from },
      metadataJson: { path: ['pluginId'], equals: pluginId ?? '' } },
    orderBy: { createdAt: 'asc' },
    take: 50,
    select: { createdAt: true, targetJson: true, metadataJson: true }
  });
  return { decision, runtimeBindingId, owner, pluginId, since: from.toISOString(), mismatches: mismatches.length, samples: mismatches.slice(0, 10) };
}

export async function switchAccessToPlugin(db: PrismaClient, input: {
  runtimeBindingId: string; pluginId: string; revision: number; shadowSince?: Date | undefined; allowMismatches?: boolean | undefined;
  decision?: HostDecision | undefined;
}) {
  const decision = input.decision ?? CHAT_ARCHIVE_READ;
  const plan = await planAccessOwnership(db, input.runtimeBindingId, input.pluginId, decision);
  if (plan.owner !== 'shadow' || plan.ownerPluginId !== input.pluginId) {
    throw new Error(`Switch only from shadow mode with ${input.pluginId}; the owner is ${plan.owner}.`);
  }
  const summary = await accessShadowSummary(db, input.runtimeBindingId, input.shadowSince, decision);
  if (!input.allowMismatches && (!plan.equal || summary.mismatches > 0)) {
    throw new Error(`Refusing to switch: ${plan.mismatchedIdentityIds.length} current and ${summary.mismatches} shadow mismatches.`);
  }
  return writeOwner(db, {
    decision, runtimeBindingId: input.runtimeBindingId, owner: 'plugin', pluginId: input.pluginId, revision: input.revision,
    receipt: { step: 'switch', at: new Date().toISOString(), revision: input.revision, legacy: plan.legacy, plugin: plan.plugin,
      mismatchedIdentityIds: plan.mismatchedIdentityIds, shadowMismatches: summary.mismatches, allowMismatches: Boolean(input.allowMismatches) }
  });
}

/** Host standing rules apply again. Recorded restrictions stay for a later switch. */
export async function rollbackAccessOwnership(db: PrismaClient, input: { runtimeBindingId: string; decision?: HostDecision | undefined }) {
  const decision = input.decision ?? CHAT_ARCHIVE_READ;
  const { owner, pluginId } = await currentOwner(db, input.runtimeBindingId, decision);
  return writeOwner(db, {
    decision, runtimeBindingId: input.runtimeBindingId, owner: 'legacy',
    receipt: { step: 'rollback', at: new Date().toISOString(), previousOwner: owner, previousPluginId: pluginId ?? null }
  });
}
