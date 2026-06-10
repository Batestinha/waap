import { EnrollmentStatus, PermissionEffect, type PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import { PolicyEngine } from '../authz/policyEngine';
import { IdentityAccessService } from '../authz/accessPlanes';
import { actorIdentityWids } from '../identity/messageActor';
import type { CommandContext } from './commandRouter';
import type { ResolvedCommandMetadata } from './commandMetadata';

export interface GuardDecision {
  allowed: boolean;
  reason?: string | undefined;
  silent?: boolean | undefined;
  scopeId?: string | undefined;
  groupId?: string | undefined;
}

export class CommandGuard {
  private readonly policy: PolicyEngine;
  private readonly access: IdentityAccessService;

  constructor(private readonly db: PrismaClient = prisma) {
    this.policy = new PolicyEngine(db);
    this.access = new IdentityAccessService(db);
  }

  async authorize(context: CommandContext, metadata: ResolvedCommandMetadata): Promise<GuardDecision> {
    if (metadata.invocation === 'private_only' && context.message.context !== 'private') {
      return { allowed: false, reason: 'Use this command in private chat.' };
    }
    if (metadata.invocation === 'group_only' && context.message.context !== 'group') {
      return { allowed: false, reason: 'Use this command in a managed group.' };
    }

    if (context.message.context === 'private' && metadata.plane !== 'system') {
      const mayReceivePrivateMessage = await this.anyActorWid(context, (wid) => this.access.mayReceivePrivateMessage(wid));
      if (!mayReceivePrivateMessage) {
        return { allowed: false, silent: true };
      }
    }

    const resolved = await this.resolveScope(context);
    if (metadata.requiresManagedGroup ?? metadata.plane === 'group_operation') {
      if (!resolved.groupId || !resolved.scopeId) {
        return { allowed: false, reason: 'This command only works in a managed group.' };
      }
    }

    const scopeId = context.scopeId ?? resolved.scopeId;
    if (metadata.requiredAccessPlane) {
      const hasPlane = await this.anyActorWid(context, (wid) =>
        this.access.hasPlane({
          wid,
          plane: metadata.requiredAccessPlane!,
          scopeId,
          groupId: resolved.groupId
        })
      );
      if (!hasPlane) {
        return { allowed: false, reason: 'Not authorized for this command plane.' };
      }
    }

    if (metadata.pluginId && scopeId) {
      const plugin = await this.db.pluginInstance.findUnique({
        where: { pluginId_scopeId: { pluginId: metadata.pluginId, scopeId } }
      });
      if (plugin && !plugin.enabled) {
        return { allowed: false, reason: `Plugin ${metadata.pluginId} is disabled in this scope.` };
      }
    }

    if (metadata.permission && scopeId) {
      let firstReasons: string[] | undefined;
      for (const actorWid of actorIdentityWids(context.actor ?? context.message.senderWid)) {
        const decision = await this.policy.explain({
          actorWid,
          action: metadata.permission,
          scopeId,
          pluginId: metadata.pluginId
        });
        if (decision.allowed) {
          return { allowed: true, scopeId, groupId: resolved.groupId };
        }
        firstReasons ??= decision.reasons;
      }
      return { allowed: false, reason: firstReasons?.join('\n') ?? 'Not authorized.' };
    }

    return { allowed: true, scopeId, groupId: resolved.groupId };
  }

  private async anyActorWid(context: CommandContext, predicate: (wid: string) => Promise<boolean>): Promise<boolean> {
    for (const wid of actorIdentityWids(context.actor ?? context.message.senderWid)) {
      if (await predicate(wid)) {
        return true;
      }
    }
    return false;
  }

  private async resolveScope(context: CommandContext): Promise<{ scopeId?: string | undefined; groupId?: string | undefined }> {
    if (context.scopeId) {
      return { scopeId: context.scopeId };
    }
    if (context.message.context !== 'group') {
      const globalScope = await this.db.scope.findFirst({ where: { kind: 'GLOBAL', name: 'Global' } });
      return { scopeId: globalScope?.id };
    }

    const group = await this.db.groupRegistry.findUnique({
      where: { chatId: context.message.chatId },
      include: {
        scopes: {
          take: 1
        }
      }
    });
    if (!group || group.enrollmentStatus !== EnrollmentStatus.ENROLLED) {
      return {};
    }
    return {
      groupId: group.id,
      scopeId: group.scopes[0]?.scopeId
    };
  }
}
