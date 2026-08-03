import { SubownerStatus, type PrismaClient } from '@prisma/client';
import { prisma } from '../../platform/db/prisma';
import { PolicyEngine } from '../../platform/governance/authz/policyEngine';
import { IdentityAccessService } from '../../platform/governance/authz/accessPlanes';
import { actorIdentityWids } from '../../platform/identity/messageActor';
import type { CommandContext } from './commandRouter';
import type { CommandPrincipal, ResolvedCommandMetadata } from './commandMetadata';
import { ActionRateLimiter } from '../../platform/security/actionRateLimiter';
import type { GroupCapabilities } from '../../platform/transport/transportTypes';
import { PrismaAuditLogger } from '../../platform/audit/auditLog';
import { PluginManager } from '../../platform/pluginRuntime/manager/pluginManager';
import { PluginScopeResolver } from '../../platform/pluginRuntime/runtime/pluginScopeResolver';
import { OFFICIAL_PLUGIN_MANIFESTS, PLUGIN_MANIFESTS } from '../../platform/pluginRuntime/registry';
import { resolveCommandTargets, type ResolvedCommandTarget, type ResolvedCommandTargets } from './commandTargets';
import { resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../../platform/tenancy/accountTenant';
import type { MessageParams } from '../../platform/i18n';
import { capabilityIsAvailable, nestedConfigBoolean } from './helpAvailability';
import {
  matchPrivateManagedTargets,
  privateManagedTargetSelection,
  PrivateManagedTargetResolver,
  selectPrivateManagedTargetArgs,
  type PrivateManagedTarget,
  type PrivateManagedTargetSelection
} from './privateManagedTargetResolver';

export type {
  PrivateManagedTargetChoice,
  PrivateManagedTargetSelection
} from './privateManagedTargetResolver';

export interface GuardDecision {
  allowed: boolean;
  reason?: string | undefined;
  reasonKey?: string | undefined;
  reasonParams?: MessageParams | undefined;
  reasonMessages?: GuardReasonMessage[] | undefined;
  silent?: boolean | undefined;
  scopeId?: string | undefined;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  targets?: ResolvedCommandTargets | undefined;
  remainingArgs?: string[] | undefined;
  privateManagedTargetSelection?: PrivateManagedTargetSelection | undefined;
}

export interface GuardReasonMessage {
  key: string;
  params?: MessageParams | undefined;
}

type PrivateManagedTargetDecision =
  | { kind: 'resolved'; target: PrivateManagedTarget; consumedArgs: number }
  | { kind: 'selection_required'; selection: PrivateManagedTargetSelection }
  | { kind: 'denied'; reason: string; reasonKey?: string | undefined; reasonParams?: MessageParams | undefined };

export class CommandGuard {
  private readonly policy: PolicyEngine;
  private readonly access: IdentityAccessService;
  private readonly rateLimiter: ActionRateLimiter;
  private readonly scopeResolver: PluginScopeResolver;
  private readonly pluginManager: PluginManager;
  private readonly privateManagedTargets: PrivateManagedTargetResolver;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId)
  ) {
    this.policy = new PolicyEngine(db, whatsAppAccountId, this.runtimeBindingId);
    this.access = new IdentityAccessService(db, whatsAppAccountId, this.runtimeBindingId);
    this.rateLimiter = new ActionRateLimiter(db, 60_000, this.runtimeBindingId);
    this.scopeResolver = new PluginScopeResolver(db, whatsAppAccountId, this.runtimeBindingId);
    this.privateManagedTargets = new PrivateManagedTargetResolver(
      db,
      this.access,
      this.scopeResolver,
      this.runtimeBindingId
    );
    this.pluginManager = new PluginManager(db, [...PLUGIN_MANIFESTS, ...OFFICIAL_PLUGIN_MANIFESTS], new PrismaAuditLogger(db), {
      whatsAppAccountId,
      runtimeBindingId: this.runtimeBindingId
    });
  }

  async authorize(context: CommandContext, metadata: ResolvedCommandMetadata): Promise<GuardDecision> {
    if (metadata.invocation === 'private_only' && context.message.context !== 'private') {
      const resolved = await this.resolveScope(context);
      return {
        allowed: false,
        reason: context.t('core.guard.privateOnly'),
        reasonKey: 'core.guard.privateOnly',
        ...(resolved.scopeId ? { scopeId: resolved.scopeId } : {}),
        ...(resolved.groupId ? { groupId: resolved.groupId } : {}),
        ...(resolved.groupWid ? { groupWid: resolved.groupWid } : {}),
        ...(resolved.managementMode ? { managementMode: resolved.managementMode } : {})
      };
    }
    if (metadata.invocation === 'group_only' && context.message.context !== 'group') {
      return {
        allowed: false,
        reason: context.t('core.guard.groupOnly'),
        reasonKey: 'core.guard.groupOnly',
        ...(context.scopeId ? { scopeId: context.scopeId } : {})
      };
    }

    if (context.message.context === 'private' && metadata.plane !== 'system' && !metadata.pluginId) {
      const mayReceivePrivateMessage = await this.anyActorWid(context, (wid) => this.access.mayReceivePrivateMessage(wid));
      if (!mayReceivePrivateMessage) {
        return { allowed: false, silent: true };
      }
    }

    const resolved = await this.resolveScope(context);
    const targetResolution = resolveCommandTargets({
      metadata,
      command: context.command,
      message: context.message,
      scopeId: context.scopeId ?? resolved.scopeId,
      groupId: resolved.groupId,
      groupWid: resolved.groupWid
    });
    if (!targetResolution.ok) {
      return {
        allowed: false,
        reason: targetResolution.reason,
        reasonKey: targetResolution.reasonKey,
        reasonParams: targetResolution.reasonParams,
        targets: targetResolution.targets,
        remainingArgs: targetResolution.remainingArgs
      };
    }
    let targets = targetResolution.targets;
    let remainingArgs = targetResolution.remainingArgs;
    const targetScope = targets.scope;
    let scopeId = targetScope?.id ?? context.scopeId ?? resolved.scopeId;
    let groupId = targetScope && targetScope.source !== 'current_scope' ? undefined : resolved.groupId;
    let groupWid = resolved.groupWid;
    let managementMode = resolved.managementMode;
    const handlerAuthorizesPrivateScope = context.message.context === 'private'
      && metadata.privateScopeAuthorization === 'handler';

    if (context.message.context === 'private' && metadata.pluginId && metadata.privateManagedTarget) {
      const privateTarget = await this.resolvePrivateManagedTarget(
        context,
        metadata.pluginId,
        metadata.privateManagedTarget,
        remainingArgs,
        targets
      );
      if (privateTarget.kind === 'selection_required') {
        return {
          allowed: false,
          privateManagedTargetSelection: privateTarget.selection,
          targets,
          remainingArgs
        };
      }
      if (privateTarget.kind === 'denied') {
        return {
          allowed: false,
          reason: privateTarget.reason,
          reasonKey: privateTarget.reasonKey,
          reasonParams: privateTarget.reasonParams,
          targets,
          remainingArgs
        };
      }

      scopeId = privateTarget.target.scopeId;
      groupId = privateTarget.target.groupId;
      groupWid = privateTarget.target.groupWid;
      managementMode = privateTarget.target.managementMode;
      remainingArgs = consumePrivateManagedTargetArgs(
        remainingArgs,
        metadata.privateManagedTarget.explicitArgPosition ?? 0,
        privateTarget.consumedArgs
      );
      targets = this.withInferredScopeTarget(targets, scopeId);
    }

    const requiresManagedGroup = metadata.requiresManagedGroup ?? metadata.plane === 'group_operation';
    if (requiresManagedGroup && !handlerAuthorizesPrivateScope) {
      if (!groupId || !scopeId) {
        return {
          allowed: false,
          reason: context.t('core.guard.managedGroupOnly'),
          reasonKey: 'core.guard.managedGroupOnly'
        };
      }
    }

    if (metadata.requiredAccessPlane) {
      const hasPlane = await this.anyActorWid(context, (wid) =>
        this.access.hasPlane({
          wid,
          plane: metadata.requiredAccessPlane!,
          scopeId,
          groupId
        })
      );
      if (!hasPlane) {
        return {
          allowed: false,
          reason: context.t('core.guard.commandPlaneUnauthorized'),
          reasonKey: 'core.guard.commandPlaneUnauthorized'
        };
      }
    }

    const requiresCurrentManagedGroupMembership =
      metadata.requiresCurrentManagedGroupMembership ?? Boolean(metadata.pluginId && requiresManagedGroup);
    if (requiresCurrentManagedGroupMembership && !handlerAuthorizesPrivateScope) {
      const currentMember = await this.anyActorWid(context, (wid) =>
        this.access.hasCurrentManagedGroupMembership({
          wid,
          ...(scopeId ? { scopeId } : {}),
          ...(groupId ? { groupId } : {}),
          ...(groupWid ? { groupWid } : {})
        })
      );
      if (!currentMember) {
        return {
          allowed: false,
          reason: context.t('core.guard.currentManagedGroupMembershipRequired'),
          reasonKey: 'core.guard.currentManagedGroupMembershipRequired'
        };
      }
    }

    if (metadata.requiredPrincipal) {
      const allowedByPrincipal = await this.hasAnyRequiredPrincipal(context, metadata.requiredPrincipal, scopeId, groupId);
      if (!allowedByPrincipal) {
        return {
          allowed: false,
          reason: context.t('core.guard.principalUnauthorized'),
          reasonKey: 'core.guard.principalUnauthorized'
        };
      }
    }

    if (metadata.pluginId && scopeId && !handlerAuthorizesPrivateScope) {
      if (!(await this.isPluginEnabled(metadata.pluginId, scopeId))) {
        return {
          allowed: false,
          reason: context.t('core.guard.pluginDisabled', { pluginId: metadata.pluginId }),
          reasonKey: 'core.guard.pluginDisabled',
          reasonParams: { pluginId: metadata.pluginId }
        };
      }
    }

    if (metadata.permission && scopeId && !handlerAuthorizesPrivateScope) {
      let firstReasons: string[] | undefined;
      let firstReasonMessages: GuardReasonMessage[] | undefined;
      let permissionAllowed = false;
      for (const actorWid of actorIdentityWids(context.actor ?? context.message.senderWid)) {
        const allowCurrentManagedGroupMember = await this.allowCurrentManagedGroupMember(metadata, scopeId, actorWid);
        const decision = await this.policy.explain({
          actorWid,
          action: metadata.permission,
          scopeId,
          pluginId: metadata.pluginId,
          ...(groupId ? { groupId } : {}),
          ...(groupWid ? { groupWid } : {}),
          requiresCurrentManagedGroupMembership,
          ...(allowCurrentManagedGroupMember ? { allowCurrentManagedGroupMember } : {})
        });
        if (decision.allowed) {
          permissionAllowed = true;
          break;
        }
        firstReasons ??= decision.reasons;
        firstReasonMessages ??= decision.reasonMessages;
      }
      if (!permissionAllowed) {
        return {
          allowed: false,
          reason: firstReasons?.join('\n') ?? context.t('core.router.notAuthorized'),
          ...(firstReasonMessages?.length ? { reasonMessages: firstReasonMessages } : {}),
          scopeId,
          ...(groupId ? { groupId } : {}),
          ...(groupWid ? { groupWid } : {}),
          ...(managementMode ? { managementMode } : {}),
          targets,
          remainingArgs
        };
      }
    }

    if (metadata.requiredBotCapabilities?.length) {
      const capabilities = await this.resolveBotCapabilities(context, groupId);
      for (const capability of metadata.requiredBotCapabilities) {
        if (!capabilityIsAvailable(capabilities, capability)) {
          return {
            allowed: false,
            reason: context.t('core.guard.botCapabilityMissing', { capability }),
            reasonKey: 'core.guard.botCapabilityMissing',
            reasonParams: { capability }
          };
        }
      }
    }

    if (metadata.dangerous) {
      const action = metadata.auditAction ?? metadata.permission ?? `${metadata.plane}.dangerous`;
      for (const actorWid of actorIdentityWids(context.actor ?? context.message.senderWid)) {
        const rateLimit = await this.rateLimiter.attempt({
          actorWid,
          action,
          scopeId,
          groupId
        });
        if (!rateLimit.allowed) {
          const retryAfterSeconds = Math.max(1, Math.ceil((rateLimit.retryAfterMs ?? 0) / 1000));
          return {
            allowed: false,
            reason: context.t('core.guard.rateLimitExceeded', { retryAfterSeconds }),
            reasonKey: 'core.guard.rateLimitExceeded',
            reasonParams: { retryAfterSeconds }
          };
        }
        return {
          allowed: true,
          scopeId,
          groupId,
          groupWid,
          managementMode,
          targets,
          remainingArgs
        };
      }
    }

    return {
      allowed: true,
      scopeId,
      groupId,
      groupWid,
      managementMode,
      targets,
      remainingArgs
    };
  }

  private async allowCurrentManagedGroupMember(
    metadata: ResolvedCommandMetadata,
    scopeId: string | undefined,
    actorWid: string
  ): Promise<boolean> {
    if (metadata.allowCurrentManagedGroupMember === true) {
      return true;
    }
    if (!metadata.pluginId || !scopeId || !metadata.allowCurrentManagedGroupMemberConfigPath) {
      return false;
    }
    try {
      const resolved = await this.pluginManager.resolveConfig(metadata.pluginId, scopeId, actorWid);
      return nestedConfigBoolean(resolved.config, metadata.allowCurrentManagedGroupMemberConfigPath) === true;
    } catch {
      return false;
    }
  }

  private async anyActorWid(context: CommandContext, predicate: (wid: string) => Promise<boolean>): Promise<boolean> {
    for (const wid of actorIdentityWids(context.actor ?? context.message.senderWid)) {
      if (await predicate(wid)) {
        return true;
      }
    }
    return false;
  }

  private async hasAnyRequiredPrincipal(
    context: CommandContext,
    requiredPrincipal: CommandPrincipal | readonly CommandPrincipal[],
    scopeId: string | undefined,
    groupId: string | undefined
  ): Promise<boolean> {
    const principals = Array.isArray(requiredPrincipal) ? requiredPrincipal : [requiredPrincipal];
    for (const principal of principals) {
      if (await this.hasPrincipal(context, principal, scopeId, groupId)) {
        return true;
      }
    }
    return false;
  }

  private async hasPrincipal(
    context: CommandContext,
    principal: CommandPrincipal,
    scopeId: string | undefined,
    groupId: string | undefined
  ): Promise<boolean> {
    const actorWids = actorIdentityWids(context.actor ?? context.message.senderWid);
    if (actorWids.length === 0) {
      return false;
    }

    switch (principal) {
      case 'bot_admin':
        return this.anyActorWid(context, (wid) =>
          this.access.hasPlane({ wid, plane: 'bot_admin', scopeId, groupId })
        );
      case 'bound_owner': {
        const identity = await this.findActorIdentityForPrincipal(actorWids);
        const candidateWids = unique([
          ...actorWids,
          identity?.wid,
          ...(identity?.aliases.map((alias) => alias.wid) ?? [])
        ].filter((wid): wid is string => Boolean(wid)));
        return Boolean(await this.db.whatsAppSession.findFirst({
          where: { runtimeBindings: { some: { id: this.runtimeBindingId } }, wid: { in: candidateWids } }
        }));
      }
      case 'active_subowner': {
        const identity = await this.findActorIdentityForPrincipal(actorWids);
        return activeSubownerStatus(identity) === SubownerStatus.ACTIVE;
      }
    }
  }

  private async findActorIdentityForPrincipal(actorWids: string[]) {
    return this.db.waIdentity.findFirst({
      where: {
        OR: [
          { wid: { in: actorWids } },
          { aliases: { some: { wid: { in: actorWids } } } }
        ]
      },
      include: {
        aliases: true,
        subowners: {
          where: { whatsAppAccountId: this.whatsAppAccountId },
          take: 1
        }
      }
    });
  }

  private async resolveBotCapabilities(
    context: CommandContext,
    groupId?: string | undefined
  ): Promise<GroupCapabilities | undefined> {
    if (context.message.context === 'group') {
      return context.transport.getGroupCapabilities(context.message.chatId);
    }
    if (!groupId) {
      return undefined;
    }
    const snapshot = await this.db.groupCapabilitySnapshot.findFirst({
      where: { groupId },
      orderBy: { checkedAt: 'desc' }
    });
    return snapshot
      ? {
          botIsMember: snapshot.botIsMember,
          botIsAdmin: snapshot.botIsAdmin,
          botIsSuperAdmin: snapshot.botIsSuperAdmin,
          canSend: snapshot.canSend,
          canChangeInfo: snapshot.canChangeInfo,
          canAddMembers: snapshot.canAddMembers,
          canRemoveMembers: snapshot.canRemoveMembers,
          canPromoteDemote: snapshot.canPromoteDemote,
          canDeleteMessages: snapshot.canDeleteMessages,
          canApproveMembers: snapshot.canApproveMembers,
          canManageInvite: snapshot.canManageInvite,
          canSetSubject: snapshot.canSetSubject,
          canSetDescription: snapshot.canSetDescription
        }
      : undefined;
  }

  private async resolveScope(context: CommandContext): Promise<{
    scopeId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  }> {
    if (context.message.context !== 'group') {
      if (context.scopeId) {
        return { scopeId: context.scopeId };
      }
      const globalScope = await this.db.scope.findFirst({
        where: { whatsAppAccountId: this.whatsAppAccountId, kind: 'GLOBAL', name: 'Global' }
      });
      return { scopeId: globalScope?.id };
    }

    const resolvedScopes = await this.scopeResolver.resolveGroupScopes(context.message.chatId);
    const resolved = context.scopeId
      ? resolvedScopes.find((scope) => scope.scopeId === context.scopeId)
      : resolvedScopes[0];
    if (!resolved) {
      return context.scopeId ? { scopeId: context.scopeId } : {};
    }
    return {
      groupId: resolved.groupId,
      scopeId: resolved.scopeId,
      groupWid: resolved.groupWid,
      managementMode: resolved.managementMode
    };
  }

  private async resolvePrivateManagedTarget(
    context: CommandContext,
    pluginId: string,
    spec: NonNullable<ResolvedCommandMetadata['privateManagedTarget']>,
    remainingArgs: string[],
    targets: ResolvedCommandTargets
  ): Promise<PrivateManagedTargetDecision> {
    switch (spec.mode) {
      case 'infer_group_or_community': {
        const actorWids = actorIdentityWids(context.actor ?? context.message.senderWid);
        const logicalTargets = await this.privateManagedTargets.list({
          actorWids,
          pluginId,
          collapseCommunities: Boolean(spec.collapseCommunities),
          qualifyWithCommunity: Boolean(spec.qualifyWithCommunity),
          enabledFor: (candidatePluginId, scopeId) => this.isPluginEnabled(candidatePluginId, scopeId)
        });
        if (logicalTargets.length === 0) {
          return {
            kind: 'denied',
            reason: context.t('core.guard.privateManagedTargetUnavailable'),
            reasonKey: 'core.guard.privateManagedTargetUnavailable'
          };
        }

        if (context.privateManagedTargetId) {
          const selected = logicalTargets.find((target) => target.id === context.privateManagedTargetId);
          return selected
            ? { kind: 'resolved', target: selected, consumedArgs: 0 }
            : {
                kind: 'denied',
                reason: context.t('core.guard.privateManagedTargetUnavailable'),
                reasonKey: 'core.guard.privateManagedTargetUnavailable'
              };
        }

        const explicitTarget = spec.explicitTargetName
          ? targets[spec.explicitTargetName]
          : undefined;
        if (explicitTarget?.id) {
          const exactMatches = matchPrivateManagedTargets(logicalTargets, explicitTarget.id, {
            includeInternalIds: true
          });
          if (exactMatches.length === 1) {
            return { kind: 'resolved', target: exactMatches[0]!, consumedArgs: 0 };
          }
          if (exactMatches.length > 1) {
            return {
              kind: 'selection_required',
              selection: privateManagedTargetSelection(exactMatches)
            };
          }
          return {
            kind: 'denied',
            reason: context.t('core.guard.privateManagedTargetUnavailable'),
            reasonKey: 'core.guard.privateManagedTargetUnavailable'
          };
        }

        if (spec.explicitArgPosition !== undefined) {
          const selected = selectPrivateManagedTargetArgs(
            logicalTargets,
            remainingArgs,
            spec.explicitArgPosition
          );
          if (selected.kind === 'selected') {
            return {
              kind: 'resolved',
              target: selected.target,
              consumedArgs: selected.consumedArgs
            };
          }
          if (selected.kind === 'ambiguous') {
            return {
              kind: 'selection_required',
              selection: privateManagedTargetSelection(selected.targets)
            };
          }
        }

        if (logicalTargets.length === 1) {
          return { kind: 'resolved', target: logicalTargets[0]!, consumedArgs: 0 };
        }

        return {
          kind: 'selection_required',
          selection: privateManagedTargetSelection(logicalTargets)
        };
      }
    }
  }

  private withInferredScopeTarget(targets: ResolvedCommandTargets, scopeId: string): ResolvedCommandTargets {
    if (targets.scope && targets.scope.source !== 'current_scope') {
      return targets;
    }
    return {
      ...targets,
      scope: {
        kind: 'scope',
        name: 'scope',
        id: scopeId,
        source: 'current_scope',
        raw: scopeId
      } satisfies ResolvedCommandTarget
    };
  }

  private async isPluginEnabled(pluginId: string, scopeId: string): Promise<boolean> {
    const scopeIds = await this.effectiveScopeIds(scopeId);
    const plugin = await this.db.pluginInstance.findFirst({
      where: {
        pluginId,
        enabled: true,
        scopeId: { in: scopeIds },
        scope: { whatsAppAccountId: this.whatsAppAccountId }
      }
    });
    return Boolean(plugin);
  }

  private async effectiveScopeIds(scopeId: string): Promise<string[]> {
    try {
      return await this.scopeResolver.resolveEffectiveScopeIds(scopeId);
    } catch {
      return [scopeId];
    }
  }
}

function consumePrivateManagedTargetArgs(args: string[], position: number, count: number): string[] {
  if (count <= 0) {
    return args;
  }
  return args.filter((_, index) => index < position || index >= position + count);
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function activeSubownerStatus(identity: unknown): string | undefined {
  const shaped = identity as {
    subowner?: { status?: string } | null;
    subowners?: Array<{ status?: string }>;
  } | null | undefined;
  return shaped?.subowners?.[0]?.status ?? shaped?.subowner?.status;
}
