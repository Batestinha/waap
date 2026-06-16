import { PermissionEffect, SubownerStatus, type PrismaClient } from '@prisma/client';
import { prisma } from '../../platform/db/prisma';
import { PolicyEngine } from '../../platform/governance/authz/policyEngine';
import { IdentityAccessService } from '../../platform/governance/authz/accessPlanes';
import { actorIdentityWids } from '../../platform/identity/messageActor';
import type { CommandContext } from './commandRouter';
import type { CommandPrincipal, ResolvedCommandMetadata } from './commandMetadata';
import { ActionRateLimiter } from '../../platform/security/actionRateLimiter';
import type { GroupCapabilities } from '../../platform/transport/transportTypes';
import { PluginScopeResolver } from '../../platform/pluginRuntime/runtime/pluginScopeResolver';
import { resolveCommandTargets, type ResolvedCommandTargets } from './commandTargets';
import { resolveBotInstanceId } from '../../platform/tenancy/botInstanceTenant';

export interface GuardDecision {
  allowed: boolean;
  reason?: string | undefined;
  silent?: boolean | undefined;
  scopeId?: string | undefined;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  targets?: ResolvedCommandTargets | undefined;
  remainingArgs?: string[] | undefined;
}

export class CommandGuard {
  private readonly policy: PolicyEngine;
  private readonly access: IdentityAccessService;
  private readonly rateLimiter: ActionRateLimiter;
  private readonly scopeResolver: PluginScopeResolver;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly botInstanceId: string = resolveBotInstanceId()
  ) {
    this.policy = new PolicyEngine(db, botInstanceId);
    this.access = new IdentityAccessService(db, botInstanceId);
    this.rateLimiter = new ActionRateLimiter(db);
    this.scopeResolver = new PluginScopeResolver(db, botInstanceId);
  }

  async authorize(context: CommandContext, metadata: ResolvedCommandMetadata): Promise<GuardDecision> {
    if (metadata.invocation === 'private_only' && context.message.context !== 'private') {
      return { allowed: false, reason: context.t('core.guard.privateOnly') };
    }
    if (metadata.invocation === 'group_only' && context.message.context !== 'group') {
      return { allowed: false, reason: context.t('core.guard.groupOnly') };
    }

    if (context.message.context === 'private' && metadata.plane !== 'system') {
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
        targets: targetResolution.targets,
        remainingArgs: targetResolution.remainingArgs
      };
    }
    const targetScope = targetResolution.targets.scope;
    const scopeId = targetScope?.id ?? context.scopeId ?? resolved.scopeId;
    const groupId = targetScope && targetScope.source !== 'current_scope' ? undefined : resolved.groupId;

    if (metadata.requiresManagedGroup ?? metadata.plane === 'group_operation') {
      if (!groupId || !scopeId) {
        return { allowed: false, reason: context.t('core.guard.managedGroupOnly') };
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
        return { allowed: false, reason: context.t('core.guard.commandPlaneUnauthorized') };
      }
    }

    if (metadata.requiredPrincipal) {
      const allowedByPrincipal = await this.hasAnyRequiredPrincipal(context, metadata.requiredPrincipal, scopeId, groupId);
      if (!allowedByPrincipal) {
        return { allowed: false, reason: context.t('core.guard.principalUnauthorized') };
      }
    }

    if (metadata.pluginId && scopeId) {
      if (!(await this.isPluginEnabled(metadata.pluginId, scopeId))) {
        return { allowed: false, reason: context.t('core.guard.pluginDisabled', { pluginId: metadata.pluginId }) };
      }
    }

    if (metadata.permission && scopeId) {
      let firstReasons: string[] | undefined;
      let permissionAllowed = false;
      for (const actorWid of actorIdentityWids(context.actor ?? context.message.senderWid)) {
        const decision = await this.policy.explain({
          actorWid,
          action: metadata.permission,
          scopeId,
          pluginId: metadata.pluginId,
          groupId
        });
        if (decision.allowed) {
          permissionAllowed = true;
          break;
        }
        firstReasons ??= decision.reasons;
      }
      if (!permissionAllowed) {
        return {
          allowed: false,
          reason: firstReasons?.join('\n') ?? context.t('core.router.notAuthorized'),
          scopeId,
          groupId,
          groupWid: resolved.groupWid,
          managementMode: resolved.managementMode,
          targets: targetResolution.targets,
          remainingArgs: targetResolution.remainingArgs
        };
      }
    }

    if (metadata.requiredBotCapabilities?.length) {
      const capabilities = await this.resolveBotCapabilities(context, groupId);
      for (const capability of metadata.requiredBotCapabilities) {
        if (!capabilityIsAvailable(capabilities, capability)) {
          return { allowed: false, reason: context.t('core.guard.botCapabilityMissing', { capability }) };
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
            reason: context.t('core.guard.rateLimitExceeded', { retryAfterSeconds })
          };
        }
        return {
          allowed: true,
          scopeId,
          groupId,
          groupWid: resolved.groupWid,
          managementMode: resolved.managementMode,
          targets: targetResolution.targets,
          remainingArgs: targetResolution.remainingArgs
        };
      }
    }

    return {
      allowed: true,
      scopeId,
      groupId,
      groupWid: resolved.groupWid,
      managementMode: resolved.managementMode,
      targets: targetResolution.targets,
      remainingArgs: targetResolution.remainingArgs
    };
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
        return Boolean(await this.db.botInstance.findFirst({
          where: { id: this.botInstanceId, boundWid: { in: candidateWids } }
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
          where: { botInstanceId: this.botInstanceId },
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
    if (context.scopeId) {
      return { scopeId: context.scopeId };
    }
    if (context.message.context !== 'group') {
      const globalScope = await this.db.scope.findFirst({
        where: { botInstanceId: this.botInstanceId, kind: 'GLOBAL', name: 'Global' }
      });
      return { scopeId: globalScope?.id };
    }

    const [resolved] = await this.scopeResolver.resolveGroupScopes(context.message.chatId);
    if (!resolved) {
      return {};
    }
    return {
      groupId: resolved.groupId,
      scopeId: resolved.scopeId,
      groupWid: resolved.groupWid,
      managementMode: resolved.managementMode
    };
  }

  private async isPluginEnabled(pluginId: string, scopeId: string): Promise<boolean> {
    const scopeIds = await this.effectiveScopeIds(scopeId);
    const plugin = await this.db.pluginInstance.findFirst({
      where: {
        pluginId,
        enabled: true,
        scopeId: { in: scopeIds },
        scope: { botInstanceId: this.botInstanceId }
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

function capabilityIsAvailable(capabilities: GroupCapabilities | undefined, capability: string): boolean {
  if (!capabilities) {
    return false;
  }
  return Boolean((capabilities as unknown as Record<string, unknown>)[capability]);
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
