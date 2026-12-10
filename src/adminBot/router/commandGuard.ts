import { SubownerStatus, type PrismaClient } from '@prisma/client';
import { decidePrivateContext, type PrivateContext, type PrivateContextResolver } from '../../platform/governance/units/privateContextResolver';
import { currentScopeClockContext, withScopeClockContext } from '../../platform/governance/scopes/scopeClockContext';
import { UnitResolver } from '../../platform/governance/units/unitResolver';
import { usableUnitWhere } from '../../platform/governance/units/sharedProfiles';
import { prisma } from '../../platform/db/prisma';
import { PolicyEngine } from '../../platform/governance/authz/policyEngine';
import { IdentityAccessService } from '../../platform/governance/authz/accessPlanes';
import { requireStableIdentityAddress } from '../../platform/identity/messageActor';
import { IdentityAddressService } from '../../platform/identity/identityAddressService';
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
import type { PrivateCommandReachSource } from '../../platform/governance/access/privateCommandReach';
import { hostPrivateCommandReach } from '../../platform/governance/access/privateCommandReach';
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
  missingInput?: boolean | undefined;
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
  /** Bot Profiles v2: the profile of the person's private context the command runs in. */
  botProfileId?: string | undefined;
}

export interface GuardReasonMessage {
  key: string;
  params?: MessageParams | undefined;
}

type PrivateManagedTargetDecision =
  | { kind: 'resolved'; target: PrivateManagedTarget; consumedArgs: number }
  | { kind: 'selection_required'; selection: PrivateManagedTargetSelection }
  | { kind: 'denied'; reason: string; reasonKey?: string | undefined; reasonParams?: MessageParams | undefined };

/** A private-context answer in the target question: `context:<key>`. */
const PRIVATE_CONTEXT_CHOICE_PREFIX = 'context:';

interface CommandActorPrincipal {
  identityId: string;
}

export class CommandGuard {
  private readonly policy: PolicyEngine;
  private readonly access: IdentityAccessService;
  private readonly rateLimiter: ActionRateLimiter;
  private readonly scopeResolver: PluginScopeResolver;
  private readonly units: UnitResolver;
  private readonly pluginManager: Pick<PluginManager, 'resolveConfig'>;
  private readonly privateManagedTargets: PrivateManagedTargetResolver;
  private readonly identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentity'>;
  private readonly reach: PrivateCommandReachSource;
  private readonly privateContexts: Pick<PrivateContextResolver, 'contextsFor' | 'rememberedChoice' | 'remember'> | undefined;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId),
    identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentity'> = new IdentityAddressService(db),
    pluginManager?: Pick<PluginManager, 'resolveConfig'>,
    reach?: PrivateCommandReachSource,
    privateContexts?: Pick<PrivateContextResolver, 'contextsFor' | 'rememberedChoice' | 'remember'>
  ) {
    this.identityAddresses = identityAddresses;
    this.privateContexts = privateContexts;
    this.reach = reach ?? hostPrivateCommandReach(db, whatsAppAccountId, this.runtimeBindingId);
    this.policy = new PolicyEngine(db, whatsAppAccountId, this.runtimeBindingId);
    this.access = new IdentityAccessService(db, whatsAppAccountId, this.runtimeBindingId);
    this.rateLimiter = new ActionRateLimiter(db, 60_000, this.runtimeBindingId);
    this.scopeResolver = new PluginScopeResolver(db, whatsAppAccountId, this.runtimeBindingId);
    this.units = new UnitResolver(db, this.runtimeBindingId);
    this.privateManagedTargets = new PrivateManagedTargetResolver(
      db,
      this.access,
      this.scopeResolver,
      this.runtimeBindingId
    );
    this.pluginManager = pluginManager ?? new PluginManager(db, [...PLUGIN_MANIFESTS, ...OFFICIAL_PLUGIN_MANIFESTS], new PrismaAuditLogger(db), {
      whatsAppAccountId,
      runtimeBindingId: this.runtimeBindingId
    });
  }

  async authorize(context: CommandContext, metadata: ResolvedCommandMetadata, options?: {
    consumeRateLimit?: boolean | undefined;
  }): Promise<GuardDecision> {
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

    const actor = commandActorPrincipal(context);
    if (!actor) {
      return {
        allowed: false,
        reason: context.t('core.guard.senderIdentityUnknown'),
        reasonKey: 'core.guard.senderIdentityUnknown'
      };
    }

    if (context.message.context === 'private' && metadata.plane !== 'system' && !metadata.pluginId) {
      const mayReceivePrivateMessage = await this.access.mayReceivePrivateMessageForIdentity(
        actor.identityId
      );
      if (!mayReceivePrivateMessage) {
        return { allowed: false, silent: true };
      }
    }

    if (context.message.context === 'private' && metadata.pluginId && !metadata.privateManagedTarget) {
      const chosen = await this.privateContextFor(context, actor.identityId, metadata.pluginId);
      if (chosen?.kind === 'ask') {
        return { allowed: false, privateManagedTargetSelection: chosen.selection };
      }
      if (chosen?.kind === 'one') {
        // Bot Profiles v2: the command runs in the person's chosen context; every check below resolves its unit to
        // that context's profile.
        const { unitId, botProfileId } = chosen.context;
        const decision = await withScopeClockContext({ scopeId: unitId, botProfileId },
          () => this.authorizeTarget({ ...context, scopeId: unitId }, metadata, actor, options));
        return decision.allowed ? { ...decision, botProfileId } : decision;
      }
    }
    return this.authorizeTarget(context, metadata, actor, options);
  }

  private async authorizeTarget(context: CommandContext, metadata: ResolvedCommandMetadata, actor: CommandActorPrincipal, options?: {
    consumeRateLimit?: boolean | undefined;
  }): Promise<GuardDecision> {
    const resolved = await this.resolveScope(context);
    if (resolved.selection) {
      return {
        allowed: false,
        privateManagedTargetSelection: resolved.selection
      };
    }
    const targetResolution = resolveCommandTargets({
      metadata,
      command: context.command,
      message: context.message,
      scopeId: context.scopeId ?? resolved.scopeId,
      groupId: resolved.groupId,
      groupWid: resolved.groupWid
    });
    let targets = targetResolution.targets;
    let remainingArgs = targetResolution.remainingArgs;
    const targetScope = targets.scope;
    let scopeId = targetScope?.id ?? context.scopeId ?? resolved.scopeId;
    let groupId = targetScope && targetScope.source !== 'current_scope' ? undefined : resolved.groupId;
    let groupWid = resolved.groupWid;
    let managementMode = resolved.managementMode;
    let grantedReach = false;
    const handlerAuthorizesPrivateScope = context.message.context === 'private'
      && metadata.privateScopeAuthorization === 'handler';

    if (context.message.context === 'private' && metadata.pluginId && metadata.privateManagedTarget) {
      const privateTarget = await this.resolvePrivateManagedTarget(
        context,
        actor,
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

      grantedReach = privateTarget.target.grantedReach === true;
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
      const hasPlane = await this.access.hasPlaneForIdentity({
        identityId: actor.identityId,
        plane: metadata.requiredAccessPlane,
        ...(scopeId ? { scopeId } : {}),
        ...(groupId ? { groupId } : {})
      });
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
    if (requiresCurrentManagedGroupMembership && !handlerAuthorizesPrivateScope && !grantedReach) {
      const currentMember = await this.access.hasCurrentManagedGroupMembershipForIdentity({
        identityId: actor.identityId,
        ...(scopeId ? { scopeId } : {}),
        ...(groupId ? { groupId } : {}),
        ...(groupWid ? { groupWid } : {}),
        ...(metadata.currentManagedGroupMembershipMode
          ? { mode: metadata.currentManagedGroupMembershipMode }
          : {})
      });
      if (!currentMember) {
        return {
          allowed: false,
          reason: context.t('core.guard.currentManagedGroupMembershipRequired'),
          reasonKey: 'core.guard.currentManagedGroupMembershipRequired'
        };
      }
    }

    if (metadata.requiredPrincipal) {
      const allowedByPrincipal = await this.hasAnyRequiredPrincipal(
        actor,
        metadata.requiredPrincipal,
        scopeId,
        groupId
      );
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
      const allowCurrentManagedGroupMember = await this.allowCurrentManagedGroupMember(
        metadata,
        scopeId,
        actor.identityId
      );
      const decision = await this.policy.explainIdentity({
        actorIdentityId: actor.identityId,
        action: metadata.permission,
        scopeId,
        pluginId: metadata.pluginId,
        ...(groupId ? { groupId } : {}),
        ...(groupWid ? { groupWid } : {}),
        requiresCurrentManagedGroupMembership,
        ...(metadata.currentManagedGroupMembershipMode
          ? { currentManagedGroupMembershipMode: metadata.currentManagedGroupMembershipMode }
          : {}),
        ...(allowCurrentManagedGroupMember ? { allowCurrentManagedGroupMember } : {}),
        ...(metadata.permissionDefault === 'allow' ? { permissionAllowedByDefault: true } : {})
      });
      if (!decision.allowed) {
        return {
          allowed: false,
          reason: decision.reasons.join('\n') || context.t('core.router.notAuthorized'),
          ...(decision.reasonMessages?.length ? { reasonMessages: decision.reasonMessages } : {}),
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

    if (!targetResolution.ok) {
      return {
        allowed: false,
        missingInput: true,
        reason: targetResolution.reason,
        reasonKey: targetResolution.reasonKey,
        reasonParams: targetResolution.reasonParams,
        scopeId,
        groupId,
        groupWid,
        targets,
        remainingArgs
      };
    }

    const decision: GuardDecision = {
      allowed: true,
      scopeId,
      groupId,
      groupWid,
      managementMode,
      targets,
      remainingArgs
    };
    return options?.consumeRateLimit === false ? decision : this.enforceRateLimit(context, metadata, decision);
  }

  async enforceRateLimit(context: CommandContext, metadata: ResolvedCommandMetadata, decision: GuardDecision): Promise<GuardDecision> {
    if (!decision.allowed || !metadata.dangerous || metadata.rateLimitExempt) return decision;
    const actor = commandActorPrincipal(context);
    if (!actor) return { allowed: false, reasonKey: 'core.guard.senderIdentityUnknown' };
    const rateLimit = await this.rateLimiter.attempt({
      actorIdentityId: actor.identityId,
      action: metadata.auditAction ?? metadata.permission ?? `${metadata.plane}.dangerous`,
      scopeId: decision.scopeId,
      groupId: decision.groupId
    });
    if (rateLimit.allowed) return decision;
    const retryAfterSeconds = Math.max(1, Math.ceil((rateLimit.retryAfterMs ?? 0) / 1000));
    return {
      ...decision,
      allowed: false,
      reason: context.t('core.guard.rateLimitExceeded', { retryAfterSeconds }),
      reasonKey: 'core.guard.rateLimitExceeded',
      reasonParams: { retryAfterSeconds }
    };
  }

  private async allowCurrentManagedGroupMember(
    metadata: ResolvedCommandMetadata,
    scopeId: string | undefined,
    actorIdentityId: string
  ): Promise<boolean> {
    if (metadata.allowCurrentManagedGroupMember === true) {
      return true;
    }
    if (!metadata.pluginId || !scopeId || !metadata.allowCurrentManagedGroupMemberConfigPath) {
      return false;
    }
    try {
      const resolved = await this.pluginManager.resolveConfig(metadata.pluginId, scopeId, actorIdentityId);
      return nestedConfigBoolean(resolved.config, metadata.allowCurrentManagedGroupMemberConfigPath) === true;
    } catch {
      return false;
    }
  }

  private async hasAnyRequiredPrincipal(
    actor: CommandActorPrincipal,
    requiredPrincipal: CommandPrincipal | readonly CommandPrincipal[],
    scopeId: string | undefined,
    groupId: string | undefined
  ): Promise<boolean> {
    const principals = Array.isArray(requiredPrincipal) ? requiredPrincipal : [requiredPrincipal];
    for (const principal of principals) {
      if (await this.hasPrincipal(actor, principal, scopeId, groupId)) {
        return true;
      }
    }
    return false;
  }

  private async hasPrincipal(
    actor: CommandActorPrincipal,
    principal: CommandPrincipal,
    scopeId: string | undefined,
    groupId: string | undefined
  ): Promise<boolean> {
    switch (principal) {
      case 'bot_admin':
        return this.access.hasPlaneForIdentity({
          identityId: actor.identityId,
          plane: 'bot_admin',
          ...(scopeId ? { scopeId } : {}),
          ...(groupId ? { groupId } : {})
        });
      case 'bound_owner':
        {
          const session = await this.db.whatsAppSession.findFirst({
            where: { runtimeBindings: { some: { id: this.runtimeBindingId } } },
            select: { wid: true }
          });
          const ownerIdentity = session?.wid
            ? await this.identityAddresses.resolveStableIdentity(session.wid).catch(() => null)
            : null;
          return ownerIdentity?.identityId === actor.identityId;
        }
      case 'active_subowner': {
        const identity = await this.db.waIdentity.findUnique({
          where: { id: actor.identityId },
          include: {
            subowners: {
              where: { whatsAppAccountId: this.whatsAppAccountId },
              take: 1
            }
          }
        });
        return activeSubownerStatus(identity) === SubownerStatus.ACTIVE;
      }
    }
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
    selection?: PrivateManagedTargetSelection | undefined;
  }> {
    if (context.message.context !== 'group') {
      if (context.scopeId) {
        return { scopeId: context.scopeId };
      }
      const globalScope = await this.db.botProfile.findFirst({
        where: { whatsAppAccountId: this.whatsAppAccountId, kind: 'GLOBAL', name: 'Global' }
      });
      return { scopeId: globalScope?.id };
    }

    const invocation = context.scopeId && currentScopeClockContext(context.scopeId);
    if (context.scopeId && invocation && invocation.botProfileId && invocation.groupWid === context.message.chatId) {
      const group = await this.db.groupRegistry.findFirst({ where: { chatId: context.message.chatId, runtimeBindingId: this.runtimeBindingId,
        enrollmentStatus: 'ENROLLED', standsAside: false }, select: { id: true, managementMode: true } });
      if (group) return { scopeId: context.scopeId, groupWid: context.message.chatId, groupId: group.id, managementMode: group.managementMode };
    }
    const resolvedScopes = await this.scopeResolver.resolveGroupScopes(context.message.chatId);
    const resolved = context.scopeId
      ? resolvedScopes.find((scope) => scope.scopeId === context.scopeId)
      : resolvedScopes.length === 1
        ? resolvedScopes[0]
        : undefined;
    if (!context.scopeId && resolvedScopes.length > 1) {
      const scopeModel = this.db.botProfile as PrismaClient['botProfile'] | undefined;
      const scopeNames = scopeModel?.findMany
        ? await scopeModel.findMany({
            where: {
              id: { in: resolvedScopes.map((scope) => scope.scopeId) },
              whatsAppAccountId: this.whatsAppAccountId
            },
            select: { id: true, name: true }
          }).catch(() => [])
        : [];
      const namesById = new Map(scopeNames.map((scope) => [scope.id, scope.name]));
      return {
        selection: {
          question: context.t('core.guard.scopeQuestion'),
          choices: resolvedScopes.map((scope) => ({
            id: scope.scopeId,
            scopeId: scope.scopeId,
            label: namesById.get(scope.scopeId)?.trim()
              || scope.groupDisplayName?.trim()
              || scope.scopeId
          }))
        }
      };
    }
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

  /**
   * Scopes the plugin granted the actor through recorded private command reach (or, while the host
   * still owns that decision, through its legacy rule). The target acts through the first allowed
   * group that is still enrolled, otherwise any enrolled group of the scope.
   */
  private async grantedReachTargets(identityId: string, pluginId: string): Promise<PrivateManagedTarget[]> {
    const reach = await this.reach.reachFor(identityId, pluginId);
    const targets: PrivateManagedTarget[] = [];
    const v2 = (await this.units.profilesMode()).v2;
    for (const row of reach) {
      const scope = v2 ? await this.reachUnit(row.scopeId) : await this.db.botProfile.findFirst({
        where: { id: row.scopeId, whatsAppAccountId: this.whatsAppAccountId },
        select: { id: true, name: true, chats: {
          where: { group: { runtimeBindingId: this.runtimeBindingId, enrollmentStatus: 'ENROLLED' } },
          orderBy: { groupId: 'asc' },
          select: { group: { select: { id: true, chatId: true } } }
        } }
      });
      if (!scope || !await this.isPluginEnabled(pluginId, scope.id)) continue;
      const groups = scope.chats.map((link) => link.group);
      const group = row.allowedGroupIds.map((id) => groups.find((candidate) => candidate.id === id)).find(Boolean) ?? groups[0];
      if (!group) continue;
      targets.push({ id: scope.id, scopeId: scope.id, displayName: scope.name, matchNames: [scope.name],
        internalMatchIds: [scope.id], groupId: group.id, groupWid: group.chatId,
        managementMode: 'MANAGE', grantedReach: true });
    }
    return targets;
  }

  /** Bot Profiles v2: a granted reach names a unit, whichever bot set it up; its groups are those this bot acts in. */
  private async reachUnit(unitId: string): Promise<{ id: string; name: string; chats: Array<{ group: { id: string; chatId: string } }> } | null> {
    const unit = await this.db.unit.findFirst({ where: { id: unitId, ...usableUnitWhere(this.whatsAppAccountId) }, select: { id: true, name: true } });
    if (!unit) return null;
    const chatIds = await this.units.chatsBotActsIn(unit.id);
    const groups = chatIds.length ? await this.db.groupRegistry.findMany({
      where: { runtimeBindingId: this.runtimeBindingId, enrollmentStatus: 'ENROLLED', chatId: { in: chatIds } },
      orderBy: { id: 'asc' },
      select: { id: true, chatId: true }
    }) : [];
    return { ...unit, chats: groups.map((group) => ({ group })) };
  }

  private async resolvePrivateManagedTarget(
    context: CommandContext,
    actor: CommandActorPrincipal,
    pluginId: string,
    spec: NonNullable<ResolvedCommandMetadata['privateManagedTarget']>,
    remainingArgs: string[],
    targets: ResolvedCommandTargets
  ): Promise<PrivateManagedTargetDecision> {
    switch (spec.mode) {
      case 'infer_group_or_community': {
        let logicalTargets = await this.privateManagedTargets.list({
          actorIdentityId: actor.identityId,
          pluginId,
          collapseCommunities: Boolean(spec.collapseCommunities),
          qualifyWithCommunity: Boolean(spec.qualifyWithCommunity),
          enabledFor: (candidatePluginId, scopeId) => this.isPluginEnabled(candidatePluginId, scopeId)
        });
        if (spec.acceptsGrantedReach === true) {
          const held = await this.grantedReachTargets(actor.identityId, pluginId);
          const heldScopes = new Set(held.map(target => target.scopeId));
          logicalTargets = [...logicalTargets.filter(target => !heldScopes.has(target.scopeId)), ...held];
        }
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

  /**
   * Bot Profiles v2, a plugin command in a private chat: the person's contexts whose profile enables the plugin.
   * An answer to the question names its context; otherwise one context, the remembered answer, or ask.
   * No context: today's behaviour.
   */
  private async privateContextFor(context: CommandContext, identityId: string, pluginId: string): Promise<
    | { kind: 'one'; context: PrivateContext }
    | { kind: 'ask'; selection: PrivateManagedTargetSelection }
    | undefined
  > {
    if (!this.privateContexts) return undefined;
    const contexts = await this.privateContexts.contextsFor(identityId);
    if (!contexts.length) return undefined;
    if (context.privateManagedTargetId?.startsWith(PRIVATE_CONTEXT_CHOICE_PREFIX)) {
      const key = context.privateManagedTargetId.slice(PRIVATE_CONTEXT_CHOICE_PREFIX.length);
      const answered = contexts.find((candidate) => candidate.key === key);
      if (answered) {
        await this.privateContexts.remember({ identityId, pluginId, context: answered });
        return { kind: 'one', context: answered };
      }
    }
    const enabling: PrivateContext[] = [];
    for (const candidate of contexts) {
      if (await this.db.pluginInstance.findFirst({ where: { pluginId, enabled: true, botProfileId: candidate.botProfileId }, select: { id: true } })) {
        enabling.push(candidate);
      }
    }
    const decision = await decidePrivateContext({ resolver: this.privateContexts, identityId, pluginId, enabling });
    if (decision.kind === 'one') return decision;
    if (decision.kind === 'none') return undefined;
    return { kind: 'ask', selection: {
      question: context.t('core.privateContext.question'),
      choices: decision.contexts.map((candidate) => ({
        id: `${PRIVATE_CONTEXT_CHOICE_PREFIX}${candidate.key}`, scopeId: candidate.unitId, label: candidate.label
      }))
    } };
  }

  private async isPluginEnabled(pluginId: string, scopeId: string): Promise<boolean> {
    if ((await this.units.profilesMode()).v2) {
      // Bot Profiles v2: the command's unit maps to the one profile this bot uses there; no inherited profiles.
      const profile = await this.units.profileInContext(scopeId);
      return Boolean(profile && await this.db.pluginInstance.findFirst({ where: { pluginId, enabled: true, botProfileId: profile }, select: { id: true } }));
    }
    const scopeIds = await this.effectiveScopeIds(scopeId);
    const plugin = await this.db.pluginInstance.findFirst({
      where: {
        pluginId,
        enabled: true,
        botProfileId: { in: scopeIds },
        botProfile: { whatsAppAccountId: this.whatsAppAccountId }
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

function commandActorPrincipal(context: CommandContext): CommandActorPrincipal | undefined {
  if (!context.actor) {
    return undefined;
  }
  try {
    const address = requireStableIdentityAddress(context.actor);
    return { identityId: address.identityId };
  } catch {
    return undefined;
  }
}

function activeSubownerStatus(identity: unknown): string | undefined {
  const shaped = identity as {
    subowner?: { status?: string } | null;
    subowners?: Array<{ status?: string }>;
  } | null | undefined;
  return shaped?.subowners?.[0]?.status ?? shaped?.subowner?.status;
}
