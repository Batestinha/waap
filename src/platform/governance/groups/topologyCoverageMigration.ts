/**
 * Historical migration adapter: moves the host-owned CommunityInheritancePolicy
 * into a plugin-owned coverage policy plus host coverage grants, and switches
 * the coverage writer one step at a time (legacy → shadow → plugin) with a
 * receipt for every step. Steady-state code must not depend on this module.
 */
import { EnrollmentStatus, Prisma, type PrismaClient } from '@prisma/client';
import {
  isCoverageFrozen,
  legacyTopologyCoverageDecision,
  type TopologyCoverageDecision,
  type TopologyCoverageOwner,
  type TopologyCoverageRoot
} from './topologyCoverage';

export const COVERAGE_POLICY_KEY_PREFIX = 'community-inheritance.v1:';

export function coveragePolicyKey(rootGroupId: string): string {
  return `${COVERAGE_POLICY_KEY_PREFIX}${rootGroupId}`;
}

export interface CoveragePolicyRecordV1 {
  schemaVersion: 1;
  enabled: boolean;
  rootChatId: string;
  updatedAt: string;
  source: 'migration' | 'operator';
  migratedFromPolicyId?: string | undefined;
}

export interface TopologyCoverageMigrationPlan {
  runtimeBindingId: string;
  pluginId: string;
  owner: TopologyCoverageOwner;
  policies: Array<{
    policyId: string;
    rootGroupId: string;
    rootChatId: string;
    rootName: string;
    enabled: boolean;
    communityScopeIds: string[];
    /** True when the root has no explicit community scope to derive. */
    unmapped: boolean;
    children: number;
  }>;
  derivedLinks: number;
  overlappingExplicitLinks: number;
  /** Children whose stored links differ from what the legacy rule derives now. */
  driftedChildren: Array<{ childGroupId: string; chatId: string; stored: string[]; expected: string[] }>;
  expectedLinks: number;
  /** Derived links of groups the bot has left. No writer touches them; they are kept as they are. */
  frozenLinks: number;
  /** Derived links whose group no longer reports the parent they came from (all kept). */
  detachedSourceLinks: number;
}

async function loadRoots(db: PrismaClient, runtimeBindingId: string) {
  const policies = await db.communityInheritancePolicy.findMany({
    where: { communityGroup: { runtimeBindingId } },
    include: {
      communityGroup: {
        include: {
          scopes: {
            where: { directlyAttached: true },
            include: { scope: { select: { id: true, name: true, kind: true } } },
            orderBy: { id: 'asc' }
          }
        }
      }
    },
    orderBy: { createdAt: 'asc' }
  });
  return policies.map((policy) => {
    const group = policy.communityGroup;
    const root: TopologyCoverageRoot = {
      id: group.id,
      chatId: group.chatId,
      displayName: group.displayName,
      managementMode: group.managementMode,
      attachedScopes: group.scopes.map((link) => ({ id: link.scope.id, name: link.scope.name, kind: link.scope.kind }))
    };
    return { policy, root };
  });
}

export async function planTopologyCoverageMigration(
  db: PrismaClient,
  runtimeBindingId: string,
  pluginId: string
): Promise<TopologyCoverageMigrationPlan> {
  const ownership = await db.topologyCoverageOwnership.findUnique({ where: { runtimeBindingId } });
  const roots = await loadRoots(db, runtimeBindingId);
  const derived = await db.scopeGroup.findMany({
    where: { inheritedFromCommunityGroupId: { not: null }, group: { runtimeBindingId } },
    select: { groupId: true, scopeId: true, directlyAttached: true, inheritedFromCommunityGroupId: true }
  });
  const plan: TopologyCoverageMigrationPlan = {
    runtimeBindingId,
    pluginId,
    owner: (ownership?.owner as TopologyCoverageOwner | undefined) ?? 'legacy',
    policies: [],
    derivedLinks: derived.length,
    overlappingExplicitLinks: derived.filter((link) => link.directlyAttached).length,
    driftedChildren: [],
    expectedLinks: 0,
    frozenLinks: 0,
    detachedSourceLinks: 0
  };
  const accounted = new Set<string>();
  for (const { policy, root } of roots) {
    const children = await db.groupRegistry.findMany({
      where: { runtimeBindingId, communityMetadata: { linkedParentChatId: root.chatId }, NOT: { chatId: root.chatId } },
      select: { id: true, chatId: true, enrollmentStatus: true }
    });
    for (const child of children) {
      accounted.add(child.id);
    }
    const communityScopeIds = root.attachedScopes.filter((scope) => scope.kind === 'COMMUNITY_LIKE').map((scope) => scope.id);
    plan.policies.push({
      policyId: policy.id,
      rootGroupId: root.id,
      rootChatId: root.chatId,
      rootName: root.displayName ?? root.chatId,
      enabled: policy.enabled,
      communityScopeIds,
      unmapped: communityScopeIds.length === 0,
      children: children.length
    });
    for (const child of children) {
      if (isCoverageFrozen(child.enrollmentStatus)) {
        plan.frozenLinks += derived.filter((link) => link.groupId === child.id).length;
        continue;
      }
      const decision: TopologyCoverageDecision | undefined = legacyTopologyCoverageDecision({ child, root, policy });
      const expected = [...(decision?.scopeIds ?? [])].sort();
      const stored = derived
        .filter((link) => link.groupId === child.id && link.inheritedFromCommunityGroupId === root.id)
        .map((link) => link.scopeId)
        .sort();
      plan.expectedLinks += expected.length;
      if (expected.join(',') !== stored.join(',')) {
        plan.driftedChildren.push({ childGroupId: child.id, chatId: child.chatId, stored, expected });
      }
    }
  }
  plan.detachedSourceLinks = derived.filter((link) => !accounted.has(link.groupId)).length;
  return plan;
}

/**
 * Step 1 (no WhatsApp side effects): write the plugin-owned policy records and
 * the host grants, and record ownership `shadow`. Takes effect on restart.
 */
export async function enterTopologyCoverageShadow(
  db: PrismaClient,
  input: { runtimeBindingId: string; pluginId: string; revision?: number | undefined; now?: Date | undefined }
) {
  const now = input.now ?? new Date();
  const plan = await planTopologyCoverageMigration(db, input.runtimeBindingId, input.pluginId);
  if (plan.owner === 'plugin') {
    throw new Error('A plugin already owns coverage for this binding; roll back first.');
  }
  return db.$transaction(async (tx) => {
    const previous = await tx.topologyCoverageOwnership.findUnique({ where: { runtimeBindingId: input.runtimeBindingId } });
    for (const policy of plan.policies) {
      const record: CoveragePolicyRecordV1 = {
        schemaVersion: 1,
        enabled: policy.enabled,
        rootChatId: policy.rootChatId,
        updatedAt: now.toISOString(),
        source: 'migration',
        migratedFromPolicyId: policy.policyId
      };
      const key = coveragePolicyKey(policy.rootGroupId);
      const existing = await tx.pluginDataRecord.findFirst({ where: { pluginId: input.pluginId, scopeId: null, key } });
      if (existing) {
        await tx.pluginDataRecord.update({ where: { id: existing.id }, data: { valueJson: record as unknown as Prisma.InputJsonValue } });
      } else {
        await tx.pluginDataRecord.create({
          data: { pluginId: input.pluginId, scopeId: null, key, valueJson: record as unknown as Prisma.InputJsonValue }
        });
      }
      await tx.topologyCoverageGrant.upsert({
        where: { rootGroupId_pluginId: { rootGroupId: policy.rootGroupId, pluginId: input.pluginId } },
        create: {
          runtimeBindingId: input.runtimeBindingId,
          rootGroupId: policy.rootGroupId,
          pluginId: input.pluginId,
          enabled: policy.enabled,
          source: 'migration'
        },
        update: { enabled: policy.enabled }
      });
    }
    const receipt = {
      step: 'shadow',
      at: now.toISOString(),
      previousOwner: previous?.owner ?? 'legacy',
      plan
    };
    await tx.topologyCoverageOwnership.upsert({
      where: { runtimeBindingId: input.runtimeBindingId },
      create: {
        runtimeBindingId: input.runtimeBindingId,
        owner: 'shadow',
        pluginId: input.pluginId,
        revision: input.revision ?? null,
        receiptJson: receipt as unknown as Prisma.InputJsonValue
      },
      update: {
        owner: 'shadow',
        pluginId: input.pluginId,
        revision: input.revision ?? null,
        receiptJson: receipt as unknown as Prisma.InputJsonValue
      }
    });
    return receipt;
  });
}

export async function topologyCoverageShadowSummary(db: PrismaClient, runtimeBindingId: string, since?: Date | undefined) {
  const where = { runtimeBindingId, ...(since ? { observedAt: { gte: since } } : {}) };
  const [matched, mismatched, recentMismatches] = await Promise.all([
    db.topologyCoverageShadowDecision.count({ where: { ...where, matched: true } }),
    db.topologyCoverageShadowDecision.count({ where: { ...where, matched: false } }),
    db.topologyCoverageShadowDecision.findMany({
      where: { ...where, matched: false },
      orderBy: { observedAt: 'desc' },
      take: 20
    })
  ]);
  return { matched, mismatched, recentMismatches };
}

/**
 * Step 2: the plugin becomes the writer. Refuses while the plan shows drift or
 * shadow mismatches exist (unless `allowMismatches`). Tags existing derived
 * links with the plugin so a later withdrawal finds them, and records which
 * links it tagged for rollback. Takes effect on restart.
 */
export async function switchTopologyCoverageToPlugin(
  db: PrismaClient,
  input: {
    runtimeBindingId: string;
    pluginId: string;
    revision: number;
    shadowSince?: Date | undefined;
    allowMismatches?: boolean | undefined;
    now?: Date | undefined;
  }
) {
  const now = input.now ?? new Date();
  const plan = await planTopologyCoverageMigration(db, input.runtimeBindingId, input.pluginId);
  if (plan.owner !== 'shadow') {
    throw new Error(`Coverage must be in shadow before switching; it is ${plan.owner}.`);
  }
  const shadow = await topologyCoverageShadowSummary(db, input.runtimeBindingId, input.shadowSince);
  if (!input.allowMismatches && (shadow.mismatched > 0 || plan.driftedChildren.length > 0)) {
    throw new Error(`Refusing to switch: ${shadow.mismatched} shadow mismatches, ${plan.driftedChildren.length} drifted children.`);
  }
  return db.$transaction(async (tx) => {
    const links = await tx.scopeGroup.findMany({
      where: { inheritedFromCommunityGroupId: { not: null }, derivedByPluginId: null, group: { runtimeBindingId: input.runtimeBindingId } },
      select: { id: true }
    });
    if (links.length > 0) {
      await tx.scopeGroup.updateMany({
        where: { id: { in: links.map((link) => link.id) } },
        data: { derivedByPluginId: input.pluginId, derivedAt: now }
      });
    }
    const receipt = {
      step: 'plugin',
      at: now.toISOString(),
      revision: input.revision,
      previousOwner: plan.owner,
      taggedLinkIds: links.map((link) => link.id),
      shadow: { matched: shadow.matched, mismatched: shadow.mismatched },
      plan
    };
    await tx.topologyCoverageOwnership.update({
      where: { runtimeBindingId: input.runtimeBindingId },
      data: {
        owner: 'plugin',
        pluginId: input.pluginId,
        revision: input.revision,
        receiptJson: receipt as unknown as Prisma.InputJsonValue
      }
    });
    return receipt;
  });
}

/**
 * Rollback: the legacy writer resumes with the policy state the plugin held
 * (grant and plugin policy both enabled), and the plugin tags are removed.
 * Derived links themselves stay, so routing does not change on rollback.
 */
export async function rollbackTopologyCoverage(
  db: PrismaClient,
  input: { runtimeBindingId: string; now?: Date | undefined }
) {
  const now = input.now ?? new Date();
  return db.$transaction(async (tx) => {
    const ownership = await tx.topologyCoverageOwnership.findUnique({ where: { runtimeBindingId: input.runtimeBindingId } });
    if (!ownership || ownership.owner === 'legacy') {
      return { step: 'legacy', at: now.toISOString(), changed: false };
    }
    const grants = await tx.topologyCoverageGrant.findMany({ where: { runtimeBindingId: input.runtimeBindingId } });
    const restored: Array<{ rootGroupId: string; enabled: boolean }> = [];
    if (ownership.owner === 'plugin') {
      for (const grant of grants) {
        const record = await tx.pluginDataRecord.findFirst({
          where: { pluginId: grant.pluginId, scopeId: null, key: coveragePolicyKey(grant.rootGroupId) }
        });
        const pluginEnabled = Boolean((record?.valueJson as { enabled?: unknown } | null | undefined)?.enabled === true);
        const enabled = grant.enabled && pluginEnabled;
        await tx.communityInheritancePolicy.upsert({
          where: { communityGroupId: grant.rootGroupId },
          create: { communityGroupId: grant.rootGroupId, enabled },
          update: { enabled }
        });
        restored.push({ rootGroupId: grant.rootGroupId, enabled });
      }
    }
    const untagged = await tx.scopeGroup.updateMany({
      where: { derivedByPluginId: { not: null }, group: { runtimeBindingId: input.runtimeBindingId } },
      data: { derivedByPluginId: null }
    });
    const receipt = {
      step: 'legacy',
      at: now.toISOString(),
      previousOwner: ownership.owner,
      previousRevision: ownership.revision,
      restoredPolicies: restored,
      untaggedLinks: untagged.count
    };
    await tx.topologyCoverageOwnership.update({
      where: { runtimeBindingId: input.runtimeBindingId },
      data: { owner: 'legacy', receiptJson: receipt as unknown as Prisma.InputJsonValue }
    });
    return { ...receipt, changed: true };
  });
}

export function isEnrolledStatus(status: EnrollmentStatus): boolean {
  return status === EnrollmentStatus.ENROLLED;
}
