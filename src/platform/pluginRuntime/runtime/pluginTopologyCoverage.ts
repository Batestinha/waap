import type { PrismaClient } from '@prisma/client';
import {
  TOPOLOGY_COVERAGE_TIMEOUT_MS,
  validateTopologyCoverageDecision,
  type TopologyCoveragePolicyView,
  type TopologyCoverageProvider,
  type TopologyCoverageProviderOutcome,
  type TopologyCoverageRequestInput,
  type TopologyCoverageRoot
} from '../../governance/groups/topologyCoverage';
import type { PluginEventDispatcher } from './pluginEventDispatcher';

export interface PluginTopologyCoverageProviderDeps {
  db: PrismaClient;
  runtimeBindingId: string;
  dispatcher: () => Pick<
    PluginEventDispatcher,
    'resolveTopologyCoverage' | 'readTopologyCoveragePolicy' | 'changeTopologyCoveragePolicy'
  > | undefined;
  /**
   * The plugin that takes new grants: the binding's recorded choice, or the only
   * loaded `group.topology` provider. Undefined when there is none or several.
   */
  ownerPluginId: () => Promise<string | undefined>;
  timeoutMs?: number | undefined;
}

type RootRef = Pick<TopologyCoverageRoot, 'id' | 'chatId' | 'displayName'>;

/**
 * Bridges host coverage enforcement to the one plugin an operator authorized
 * for a root. The plugin decides; this provider checks the grant, bounds the
 * call and validates the answer. A missing, failing or slow provider denies.
 */
export function createPluginTopologyCoverageProvider(deps: PluginTopologyCoverageProviderDeps): TopologyCoverageProvider {
  const timeoutMs = deps.timeoutMs ?? TOPOLOGY_COVERAGE_TIMEOUT_MS;

  const grantFor = async (rootGroupId: string) => {
    const grants = await deps.db.topologyCoverageGrant.findMany({
      where: { rootGroupId, runtimeBindingId: deps.runtimeBindingId },
      orderBy: { createdAt: 'asc' }
    });
    if (grants.length === 0) {
      return undefined;
    }
    const preferred = await deps.ownerPluginId();
    return grants.find((grant) => grant.pluginId === preferred) ?? grants[0];
  };

  const policyRoot = (root: RootRef) => ({
    groupId: root.id,
    chatId: root.chatId,
    ...(root.displayName ? { displayName: root.displayName } : {})
  });

  return {
    async decide(input: TopologyCoverageRequestInput): Promise<TopologyCoverageProviderOutcome> {
      const grant = await grantFor(input.root.id);
      if (!grant) {
        return { kind: 'not-authorized' };
      }
      if (!grant.enabled) {
        return { kind: 'withdrawn', pluginId: grant.pluginId };
      }
      const dispatcher = deps.dispatcher();
      if (!dispatcher) {
        return { kind: 'denied', pluginId: grant.pluginId, reason: 'plugins are not loaded' };
      }
      const result = await dispatcher.resolveTopologyCoverage(grant.pluginId, {
        trigger: input.trigger,
        dryRun: input.dryRun,
        child: {
          groupId: input.child.id,
          chatId: input.child.chatId,
          ...(input.child.displayName ? { displayName: input.child.displayName } : {}),
          enrollmentStatus: input.child.enrollmentStatus,
          managementMode: input.child.managementMode,
          ...(typeof input.child.isCommunityAnnounce === 'boolean' ? { isCommunityAnnounce: input.child.isCommunityAnnounce } : {})
        },
        root: {
          groupId: input.root.id,
          chatId: input.root.chatId,
          ...(input.root.displayName ? { displayName: input.root.displayName } : {}),
          managementMode: input.root.managementMode,
          attachedScopes: input.root.attachedScopes.map((scope) => ({
            scopeId: scope.id,
            name: scope.name,
            collectionKind: scope.kind,
            memberCollection: scope.memberCollection
          }))
        },
        receivedAt: new Date()
      }, timeoutMs);
      if (result.kind !== 'answered') {
        return { kind: 'denied', pluginId: grant.pluginId, reason: result.reason };
      }
      const validated = validateTopologyCoverageDecision(result.value, input);
      if (!validated.ok) {
        return { kind: 'denied', pluginId: grant.pluginId, reason: validated.reason };
      }
      return { kind: 'decided', pluginId: grant.pluginId, decision: validated.decision };
    },

    async readPolicy(root: RootRef): Promise<TopologyCoveragePolicyView> {
      const grant = await grantFor(root.id);
      if (!grant) {
        return { enabled: false, authorized: false };
      }
      const dispatcher = deps.dispatcher();
      const state = grant.enabled && dispatcher
        ? await dispatcher.readTopologyCoveragePolicy(grant.pluginId, policyRoot(root), timeoutMs)
        : undefined;
      const pluginState = state?.kind === 'answered' ? state.value : undefined;
      return {
        enabled: grant.enabled && Boolean(pluginState?.enabled),
        authorized: grant.enabled,
        pluginId: grant.pluginId,
        updatedAt: grant.updatedAt
      };
    },

    async changePolicy(input): Promise<TopologyCoveragePolicyView> {
      const existing = await grantFor(input.root.id);
      const pluginId = existing?.pluginId ?? await deps.ownerPluginId();
      if (!pluginId) {
        throw new Error('No single installed plugin provides community inheritance for this account (group.topology).');
      }
      const dispatcher = deps.dispatcher();
      if (!dispatcher) {
        throw new Error('Plugins are not loaded in this process.');
      }
      if (!input.enabled) {
        // Withdraw authority first so a failing plugin cannot keep coverage alive.
        await deps.db.topologyCoverageGrant.updateMany({
          where: { rootGroupId: input.root.id, pluginId },
          data: { enabled: false }
        });
      }
      const result = await dispatcher.changeTopologyCoveragePolicy(pluginId, {
        root: policyRoot(input.root),
        enabled: input.enabled,
        ...(input.actorIdentityId ? { actorIdentityId: input.actorIdentityId } : {}),
        changedAt: new Date()
      }, timeoutMs);
      if (result.kind !== 'answered') {
        throw new Error(`The coverage provider ${pluginId} refused the policy change: ${result.reason}`);
      }
      const enabled = input.enabled && result.value.enabled;
      const grant = await deps.db.topologyCoverageGrant.upsert({
        where: { rootGroupId_pluginId: { rootGroupId: input.root.id, pluginId } },
        create: {
          runtimeBindingId: deps.runtimeBindingId,
          rootGroupId: input.root.id,
          pluginId,
          enabled,
          source: 'operator'
        },
        update: { enabled }
      });
      return { enabled, authorized: grant.enabled, pluginId, updatedAt: grant.updatedAt };
    }
  };
}
