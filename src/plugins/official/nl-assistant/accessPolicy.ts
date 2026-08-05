import type { AssistantConfig } from '../../../platform/nlAssistant';

export const ASSISTANT_ALLOWED_PERMISSION = 'assistant.allowed';

export interface ManagedAssistantPermissionInput {
  actorIdentityId: string;
  action: typeof ASSISTANT_ALLOWED_PERMISSION;
  scopeId: string;
  pluginId: 'official.nl-assistant';
  groupId?: string | undefined;
  groupWid?: string | undefined;
  requiresCurrentManagedGroupMembership: true;
  currentManagedGroupMembershipMode: 'effective_scope';
  allowCurrentManagedGroupMember?: true | undefined;
}

export interface ManagedAssistantPermissionDecision {
  allowed: boolean;
  reasons: string[];
}

export type ExplainManagedAssistantPermission = (
  input: ManagedAssistantPermissionInput
) => Promise<ManagedAssistantPermissionDecision>;

/**
 * Current managed-group membership is necessary but does not grant assistant access by itself.
 * A member is admitted only through a normal role/override or when the scope explicitly enables
 * its existing member-assistant allowance. The schema default is false, so missing config fails closed.
 */
export function managedAssistantPermissionInput(input: {
  actorIdentityId: string;
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  config: Pick<AssistantConfig, 'access'>;
}): ManagedAssistantPermissionInput {
  return {
    actorIdentityId: input.actorIdentityId,
    action: ASSISTANT_ALLOWED_PERMISSION,
    scopeId: input.scopeId,
    pluginId: 'official.nl-assistant',
    ...(input.groupId ? { groupId: input.groupId } : {}),
    ...(input.groupWid ? { groupWid: input.groupWid } : {}),
    requiresCurrentManagedGroupMembership: true,
    currentManagedGroupMembershipMode: 'effective_scope',
    ...(input.config.access.allowScopeMemberMentions
      ? { allowCurrentManagedGroupMember: true as const }
      : {})
  };
}

export async function explainManagedAssistantAccess(input: {
  actorIdentityId: string;
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  config: Pick<AssistantConfig, 'access'>;
  explainPermission?: ExplainManagedAssistantPermission | undefined;
}): Promise<ManagedAssistantPermissionDecision> {
  if (!input.explainPermission) {
    return { allowed: false, reasons: ['Permission explanation is unavailable.'] };
  }
  if (!input.actorIdentityId.trim()) {
    return { allowed: false, reasons: ['No caller identity is available.'] };
  }
  try {
    return await input.explainPermission(managedAssistantPermissionInput({
      actorIdentityId: input.actorIdentityId,
      scopeId: input.scopeId,
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.groupWid ? { groupWid: input.groupWid } : {}),
      config: input.config
    }));
  } catch {
    return { allowed: false, reasons: ['Permission explanation failed.'] };
  }
}
